/* ============================================================================
 * Visual Origami Editor — Frontend (Vanilla JS + SVG)
 *
 * Source of truth: ordered symbolic construction declarations.
 * Coordinates returned by /api/fold and /api/split (origami-query + Z3) are
 * used strictly for rendering and planarized .in export; subsequent folds
 * reference points/lines by symbolic name so round-off never leaks into SMT
 * validation.
 * ============================================================================ */

(() => {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const PAD = 50;
  const PAPER_SIZE = 500;
  const EPS = 1e-9;

  const CORNERS = {
    LB: { x: 0, y: 0 },
    RB: { x: 1, y: 0 },
    RT: { x: 1, y: 1 },
    LT: { x: 0, y: 1 },
  };

  // Virtual paper-edge definitions: lazily materialized as border reference lines
  // (fold1 between adjacent corners) when picked as a line operand.
  const PAPER_BORDERS = [
    { name: "Lbot", p1: "LB", p2: "RB", x1: 0, y1: 0, x2: 1, y2: 0 },
    { name: "Lright", p1: "RT", p2: "RB", x1: 1, y1: 1, x2: 1, y2: 0 },
    { name: "Ltop", p1: "LT", p2: "RT", x1: 0, y1: 1, x2: 1, y2: 1 },
    { name: "Lleft", p1: "LT", p2: "LB", x1: 0, y1: 1, x2: 0, y2: 0 },
  ];

  // Axiom & operation metadata (matching origami_smt_imported/Parser.hs & Eval.hs)
  const TOOLS = {
    select: {
      title: "Select / Inspect",
      desc: "Click a segment to toggle crease/guide, split, or remove it; click a grid line to mark it as a crease.",
      slots: [],
      solutions: null,
    },
    intersect: {
      title: "Symbolic Intersection",
      desc: "Create an exact named point where two constructed lines cross (p = intersect L1 L2).",
      op: () => "intersect",
      prefix: "p",
      slots: [
        { kind: "line", label: "Line 1 (L1)" },
        { kind: "line", label: "Line 2 (L2)" },
      ],
      solutions: null,
    },
    split: {
      title: "Split Line at Point",
      desc: "Break an active line/segment at a point. Validates collinearity (Z3) and both resulting sub-segments, then eliminates the original.",
      op: () => "split",
      prefix: "S",
      slots: [
        { kind: "segment", label: "Line / Segment to split" },
        { kind: "point", label: "Split point on line (P)" },
      ],
      solutions: null,
    },
    remove: {
      title: "Remove Line",
      desc: "Click any fold, split segment, or grid crease on the canvas to remove it immediately — even if it breaks flat-foldability. Downstream constructions remain intact.",
      slots: [],
      solutions: null,
    },
    fold1: {
      title: "Axiom O1 — Point–Point Line",
      desc: "Fold a crease passing through two distinct points P1 and P2.",
      refImage: "assets/axioms/o1.png",
      op: () => "fold1",
      prefix: "L",
      slots: [
        { kind: "point", label: "Point 1 (P1)" },
        { kind: "point", label: "Point 2 (P2)" },
      ],
      solutions: null,
    },
    fold2: {
      title: "Axiom O2 — Point onto Point",
      desc: "Perpendicular bisector folding point P1 onto point P2.",
      refImage: "assets/axioms/o2.png",
      op: () => "fold2",
      prefix: "L",
      slots: [
        { kind: "point", label: "Point 1 (P1)" },
        { kind: "point", label: "Point 2 (P2)" },
      ],
      solutions: null,
    },
    fold3: {
      title: "Axiom O3 — Line onto Line",
      desc: "Angle bisector folding line L1 onto line L2 (swap L1/L2 for the other bisector).",
      refImage: "assets/axioms/o3.png",
      op: () => "fold3",
      prefix: "L",
      slots: [
        { kind: "line", label: "Line 1 (L1)" },
        { kind: "line", label: "Line 2 (L2)" },
      ],
      solutions: null,
    },
    fold4: {
      title: "Axiom O4 — Perpendicular Through Point",
      desc: "Fold perpendicular to line L passing through point P.",
      refImage: "assets/axioms/o4.png",
      op: () => "fold4",
      prefix: "L",
      slots: [
        { kind: "point", label: "Point (P)" },
        { kind: "line", label: "Line (L)" },
      ],
      solutions: null,
    },
    fold5: {
      title: "Axiom O5 — Point onto Line Through Pivot",
      desc: "Fold point P onto line L with the crease passing through pivot point Q (up to 2 solutions).",
      refImage: "assets/axioms/o5.png",
      op: (sol) => `fold5_${sol}`,
      prefix: "L",
      slots: [
        { kind: "point", label: "Point to fold (P)" },
        { kind: "point", label: "Pivot point (Q)" },
        { kind: "line", label: "Target line (L)" },
      ],
      solutions: [1, 2],
      solutionHelp: "Sol 1 arrives first rotating P clockwise about Q onto L; Sol 2 is the second solution.",
    },
    fold6: {
      title: "Axiom O6 — Two Points onto Two Lines",
      desc: "Simultaneously fold P1 onto L1 and P2 onto L2 (cubic equation, up to 3 solutions).",
      refImage: "assets/axioms/o6.png",
      op: (sol) => `fold6_${sol}`,
      prefix: "L",
      slots: [
        { kind: "point", label: "Point 1 (P1)" },
        { kind: "line", label: "Line 1 (L1)" },
        { kind: "point", label: "Point 2 (P2)" },
        { kind: "line", label: "Line 2 (L2)" },
      ],
      solutions: [1, 2, 3],
      solutionHelp: "Solutions 1..3 are ordered along the parabola directrix L1 (see origami_smt README).",
    },
    fold7: {
      title: "Axiom O7 — Point onto Line, Perp to Line",
      desc: "Fold point P onto target line L_target such that the crease is perpendicular to L_perp.",
      refImage: "assets/axioms/o7.png",
      op: () => "fold7",
      prefix: "L",
      slots: [
        { kind: "point", label: "Point to fold (P)" },
        { kind: "line", label: "Perpendicular line (L⊥)" },
        { kind: "line", label: "Target line (L_target)" },
      ],
      solutions: null,
    },
  };

  // ============================================================================
  // Application State
  // ============================================================================

  const state = {
    declarations: [],          // Ordered symbolic declarations (source of truth)
    lines: {},                 // { name: { x1, y1, x2, y2 } } from origami-query
    points: { ...CORNERS },    // { name: { x, y } } from origami-query
    guideOnlyLines: new Set(), // Segment/line IDs excluded from .in export
    lastOri: "",
    mvAssignments: null,       // C++ solver M/V overlay edges
    solveResult: null,         // Full JSON result from POST /api/solve (including faces & layers)

    // Undo / redo stacks of snapshots { declarations, guideOnlyLines }
    undoStack: [],
    redoStack: [],

    // Active tool & picking state
    tool: "select",
    solutionIndex: 1,
    picks: [],                 // Selected operands for current tool
    selectedGridLine: null,    // { id, orientation: 'v'|'h', k, total }
    selectedSegmentId: null,   // Active segment ID selected in Select mode

    // Grid, solver, export & display settings
    showGrid: true,
    gridType: "square",        // "square" | "triangle"
    gridN: 4,
    gridM: 4,
    showLabels: true,
    autoApply: true,
    bypassZ3: false,
    mergePoints: true,
    mergeTolerance: 1e-6,
    inExportScale: 100,
    solveMode: "global",
    solveEngine: "cegar",
    solveExtend: false,
    showFaceLayers: true,

    // 3D Print export & interactive preview settings
    print3dMode: "folded",
    print3dFormat: "binary",
    print3dSize: 100,
    print3dThickness: 0.4,
    print3dBaseThickness: 2.0,
    print3dConnectHinges: true,
    print3dCurl: 60,
    print3dAngles: "",
    preview3dYaw: -0.62,
    preview3dPitch: 0.68,
    preview3dZoom: 1.0,
    preview3dExplode: 10,
    preview3dShowBends: true,
    preview3dColorMode: "paper",

    // UI transient
    busy: false,
    previewTab: "in",
    rightTab: "segments",
  };

  // ============================================================================
  // DOM References
  // ============================================================================

  const els = {
    svg: document.getElementById("origami-svg"),
    layerPaper: document.getElementById("layer-paper"),
    layerGrid: document.getElementById("layer-grid"),
    layerCreases: document.getElementById("layer-creases"),
    layerFolds: document.getElementById("layer-folds"),
    layerMv: document.getElementById("layer-mv"),
    layerSelection: document.getElementById("layer-selection"),
    layerPoints: document.getElementById("layer-points"),
    layerLabels: document.getElementById("layer-labels"),

    backendStatus: document.getElementById("backend-status"),
    promptText: document.getElementById("prompt-text"),
    coordReadout: document.getElementById("coord-readout"),
    toast: document.getElementById("toast"),
    canvasStats: document.getElementById("canvas-stats"),

    toolBtns: Array.from(document.querySelectorAll(".tool-btn")),
    toolsModeTag: document.getElementById("tools-mode-tag"),
    chkBypassZ3: document.getElementById("chk-bypass-z3"),
    bypassZ3Bar: document.querySelector(".bypass-z3-bar"),
    btnSplitAll: document.getElementById("btn-split-all"),
    segmentSelectionBox: document.getElementById("segment-selection-box"),
    selectedSegLabel: document.getElementById("selected-seg-label"),
    btnSegToggleCrease: document.getElementById("btn-seg-toggle-crease"),
    btnSegSplit: document.getElementById("btn-seg-split"),
    btnSegDelete: document.getElementById("btn-seg-delete"),

    solutionSelector: document.getElementById("solution-selector"),
    solutionButtons: document.getElementById("solution-buttons"),
    solutionHelp: document.getElementById("solution-help"),
    axiomTitle: document.getElementById("axiom-title"),
    axiomDesc: document.getElementById("axiom-desc"),
    axiomRefWrap: document.getElementById("axiom-ref-wrap"),
    axiomRefImg: document.getElementById("axiom-ref-img"),
    operandSlots: document.getElementById("operand-slots"),
    btnCreateFold: document.getElementById("btn-create-fold"),
    btnResetPick: document.getElementById("btn-reset-pick"),
    chkAutoApply: document.getElementById("chk-auto-apply"),

    chkGrid: document.getElementById("chk-grid"),
    selectGridType: document.getElementById("select-grid-type"),
    labelGridN: document.getElementById("label-grid-n"),
    inputGridN: document.getElementById("input-grid-n"),
    rowGridM: document.getElementById("row-grid-m"),
    inputGridM: document.getElementById("input-grid-m"),
    chkLabels: document.getElementById("chk-labels"),
    gridSelectionBox: document.getElementById("grid-selection-box"),
    selectedGridLabel: document.getElementById("selected-grid-label"),
    btnToggleGridCrease: document.getElementById("btn-toggle-grid-crease"),

    rightTabBtns: Array.from(document.querySelectorAll(".right-tab-btn")),
    panelSegments: document.getElementById("panel-segments"),
    panelHistory: document.getElementById("panel-history"),
    segmentsList: document.getElementById("segments-list"),
    segmentsCount: document.getElementById("segments-count"),
    historyList: document.getElementById("history-list"),
    historyCount: document.getElementById("history-count"),

    chkMergePoints: document.getElementById("chk-merge-points"),
    selectMergeTol: document.getElementById("select-merge-tol"),
    selectInScale: document.getElementById("select-in-scale"),
    btnPreviewInPanel: document.getElementById("btn-preview-in-panel"),
    btnExportInPanel: document.getElementById("btn-export-in-panel"),
    statVertices: document.getElementById("stat-vertices"),
    statEdges: document.getElementById("stat-edges"),
    statMerged: document.getElementById("stat-merged"),

    selectSolveMode: document.getElementById("select-solve-mode"),
    rowSolveEngine: document.getElementById("row-solve-engine"),
    selectSolveEngine: document.getElementById("select-solve-engine"),
    chkSolveExtend: document.getElementById("chk-solve-extend"),
    chkShowLayers: document.getElementById("chk-show-layers"),
    btnSolvePanel: document.getElementById("btn-solve-panel"),
    btnClearMv: document.getElementById("btn-clear-mv"),
    btnExportFoldJson: document.getElementById("btn-export-fold-json"),
    solveResultCard: document.getElementById("solve-result-card"),
    solveStatusBadge: document.getElementById("solve-status-badge"),
    solveMeta: document.getElementById("solve-meta"),
    solveMessage: document.getElementById("solve-message"),

    print3dBox: document.getElementById("print3d-box"),
    select3dMode: document.getElementById("select-3d-mode"),
    select3dFormat: document.getElementById("select-3d-format"),
    input3dSize: document.getElementById("input-3d-size"),
    label3dThickness: document.getElementById("label-3d-thickness"),
    input3dThickness: document.getElementById("input-3d-thickness"),
    row3dHinges: document.getElementById("row-3d-hinges"),
    chk3dHinges: document.getElementById("chk-3d-hinges"),
    row3dAngles: document.getElementById("row-3d-angles"),
    input3dAngles: document.getElementById("input-3d-angles"),
    btnPreview3d: document.getElementById("btn-preview-3d"),
    btnExport3d: document.getElementById("btn-export-3d"),

    preview3dModal: document.getElementById("preview-3d-modal"),
    modal3dBackdrop: document.getElementById("modal-3d-backdrop"),
    modal3dTitle: document.getElementById("modal-3d-title"),
    btnClose3dModal: document.getElementById("btn-close-3d-modal"),
    canvas3d: document.getElementById("canvas-3d"),
    wrap3dExplode: document.getElementById("wrap-3d-explode"),
    range3dExplode: document.getElementById("range-3d-explode"),
    wrap3dCurl: document.getElementById("wrap-3d-curl"),
    range3dCurl: document.getElementById("range-3d-curl"),
    val3dCurl: document.getElementById("val-3d-curl"),
    wrap3dPreviewBends: document.getElementById("wrap-3d-preview-bends"),
    chk3dPreviewBends: document.getElementById("chk-3d-preview-bends"),
    select3dColor: document.getElementById("select-3d-color"),
    preview3dStats: document.getElementById("preview-3d-stats"),
    btnSide3dView: document.getElementById("btn-side-3d-view"),
    btnReset3dView: document.getElementById("btn-reset-3d-view"),
    btnDownload3dModal: document.getElementById("btn-download-3d-modal"),

    btnUndo: document.getElementById("btn-undo"),
    btnRedo: document.getElementById("btn-redo"),
    btnClear: document.getElementById("btn-clear"),
    btnExportIn: document.getElementById("btn-export-in"),
    btnPreviewIn: document.getElementById("btn-preview-in"),
    btnExportOri: document.getElementById("btn-export-ori"),
    btnSolve: document.getElementById("btn-solve"),

    previewModal: document.getElementById("preview-modal"),
    modalBackdrop: document.getElementById("modal-backdrop"),
    modalCode: document.getElementById("modal-code"),
    btnCloseModal: document.getElementById("btn-close-modal"),
    btnCopyPreview: document.getElementById("btn-copy-preview"),
    btnDownloadPreview: document.getElementById("btn-download-preview"),
    tabBtns: Array.from(document.querySelectorAll(".tab-btn")),
  };

  // ============================================================================
  // Math & Geometry Utilities
  // ============================================================================

  function gcd(a, b) {
    a = Math.abs(a);
    b = Math.abs(b);
    while (b !== 0) {
      const t = a % b;
      a = b;
      b = t;
    }
    return a || 1;
  }

  function reduceFrac(num, den) {
    const g = gcd(num, den);
    return [num / g, den / g];
  }

  function toSvgX(x) {
    return PAD + x * PAPER_SIZE;
  }

  function toSvgY(y) {
    return PAD + (1 - y) * PAPER_SIZE;
  }

  function fromSvgPoint(evt) {
    const pt = els.svg.createSVGPoint();
    pt.x = evt.clientX;
    pt.y = evt.clientY;
    const ctm = els.svg.getScreenCTM();
    if (!ctm) return { x: 0, y: 0 };
    const local = pt.matrixTransform(ctm.inverse());
    return {
      x: (local.x - PAD) / PAPER_SIZE,
      y: 1 - (local.y - PAD) / PAPER_SIZE,
    };
  }

  /**
   * Parametric clipping of an infinite line through (x1,y1)-(x2,y2) to [0,1]^2.
   * Returns { x1, y1, x2, y2 } or null if the line misses the unit square.
   */
  function clipInfiniteLineToUnitSquare(x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    if (Math.hypot(dx, dy) < 1e-12) return null;

    const candidates = [];

    function pushIfValid(x, y) {
      if (x >= -1e-7 && x <= 1 + 1e-7 && y >= -1e-7 && y <= 1 + 1e-7) {
        const cx = Math.min(1, Math.max(0, x));
        const cy = Math.min(1, Math.max(0, y));
        for (const p of candidates) {
          if (Math.hypot(p.x - cx, p.y - cy) < 1e-7) return;
        }
        candidates.push({ x: cx, y: cy });
      }
    }

    if (Math.abs(dx) > 1e-12) {
      const t0 = (0 - x1) / dx;
      pushIfValid(0, y1 + t0 * dy);
      const t1 = (1 - x1) / dx;
      pushIfValid(1, y1 + t1 * dy);
    }
    if (Math.abs(dy) > 1e-12) {
      const t2 = (0 - y1) / dy;
      pushIfValid(x1 + t2 * dx, 0);
      const t3 = (1 - y1) / dy;
      pushIfValid(x1 + t3 * dx, 1);
    }

    if (candidates.length < 2) return null;

    let bestA = candidates[0];
    let bestB = candidates[1];
    let bestDist = Math.hypot(bestA.x - bestB.x, bestA.y - bestB.y);
    for (let i = 0; i < candidates.length; i++) {
      for (let j = i + 1; j < candidates.length; j++) {
        const d = Math.hypot(candidates[i].x - candidates[j].x, candidates[i].y - candidates[j].y);
        if (d > bestDist) {
          bestDist = d;
          bestA = candidates[i];
          bestB = candidates[j];
        }
      }
    }

    if (bestDist < EPS) return null;
    return { x1: bestA.x, y1: bestA.y, x2: bestB.x, y2: bestB.y };
  }

  /** True if segment lies entirely along one of the four edges of [0,1]^2. */
  function isSegmentOnBoundary(seg) {
    if (!seg) return false;
    const onLeft = Math.abs(seg.x1) < 1e-7 && Math.abs(seg.x2) < 1e-7;
    const onRight = Math.abs(seg.x1 - 1) < 1e-7 && Math.abs(seg.x2 - 1) < 1e-7;
    const onBottom = Math.abs(seg.y1) < 1e-7 && Math.abs(seg.y2) < 1e-7;
    const onTop = Math.abs(seg.y1 - 1) < 1e-7 && Math.abs(seg.y2 - 1) < 1e-7;
    return onLeft || onRight || onBottom || onTop;
  }

  function gridLineId(orientation, k, total) {
    const [rk, rt] = reduceFrac(k, total);
    return `grid_${orientation}_${rk}_${rt}`;
  }

  function gridLineSegment(orientation, k, total) {
    const frac = k / total;
    if (orientation === "v") {
      return { x1: frac, y1: 0, x2: frac, y2: 1 };
    }
    return { x1: 0, y1: frac, x2: 1, y2: frac };
  }

  function parseGridLineId(id) {
    const m = /^grid_(v|h)_(\d+)_(\d+)$/.exec(id);
    if (!m) return null;
    return { id, orientation: m[1], k: Number(m[2]), total: Number(m[3]) };
  }

  function formatCoord(n) {
    const v = Math.abs(n) < 1e-12 ? 0 : n;
    return Number(v.toFixed(10)).toString();
  }

  // ============================================================================
  // Active Segment Derivation (replays line, crease, split, remove_segment)
  // ============================================================================

  /**
   * Derives the current list of independent active segments on the paper from
   * `declarations`, `lines`, and `points`.
   *
   * When a `split` declaration breaks segment `target` at point `P`, `target`
   * is REMOVED and replaced in-place by two independent sub-segments (`left`
   * and `right`), each remembering its underlying symbolic `rootLine`.
   */
  function computeActiveSegments(declarations = state.declarations, lines = state.lines, points = state.points) {
    const segMap = new Map(); // id -> segment object
    const order = [];         // ordered segment IDs

    function insertSeg(seg) {
      if (!segMap.has(seg.id)) order.push(seg.id);
      segMap.set(seg.id, seg);
    }

    function replaceSeg(targetId, leftSeg, rightSeg) {
      const idx = order.indexOf(targetId);
      segMap.delete(targetId);
      if (idx >= 0) {
        order.splice(idx, 1, leftSeg.id, rightSeg.id);
      } else {
        order.push(leftSeg.id, rightSeg.id);
      }
      segMap.set(leftSeg.id, leftSeg);
      segMap.set(rightSeg.id, rightSeg);
    }

    function deleteSeg(segId) {
      segMap.delete(segId);
      const idx = order.indexOf(segId);
      if (idx >= 0) order.splice(idx, 1);
    }

    for (const decl of declarations) {
      if (decl.type === "line") {
        const raw = lines[decl.name];
        if (!raw) continue;
        const clipped = clipInfiniteLineToUnitSquare(raw.x1, raw.y1, raw.x2, raw.y2);
        if (!clipped) continue;
        insertSeg({
          id: decl.name,
          rootLine: decl.name,
          x1: clipped.x1,
          y1: clipped.y1,
          x2: clipped.x2,
          y2: clipped.y2,
          isGrid: false,
          isSplitChild: false,
          isBoundary: isSegmentOnBoundary(clipped),
          label: `${decl.name} (${decl.fold})`,
        });
      } else if (decl.type === "crease") {
        if (decl.seg) {
          insertSeg({
            id: decl.line,
            rootLine: decl.line,
            x1: decl.seg.x1,
            y1: decl.seg.y1,
            x2: decl.seg.x2,
            y2: decl.seg.y2,
            isGrid: decl.isGrid !== false,
            isSplitChild: false,
            isBoundary: false,
            label: decl.label || decl.line,
          });
        } else {
          const g = parseGridLineId(decl.line);
          if (!g || g.k <= 0 || g.k >= g.total) continue;
          const seg = gridLineSegment(g.orientation, g.k, g.total);
          insertSeg({
            id: decl.line,
            rootLine: decl.line,
            x1: seg.x1,
            y1: seg.y1,
            x2: seg.x2,
            y2: seg.y2,
            isGrid: true,
            isSplitChild: false,
            isBoundary: false,
            label: `${g.orientation === "v" ? "x" : "y"}=${g.k}/${g.total}`,
          });
        }
      } else if (decl.type === "split") {
        const parent = segMap.get(decl.target);
        const pt = points[decl.point];
        if (!parent || !pt) continue;
        const leftSeg = {
          id: decl.left,
          rootLine: parent.rootLine,
          x1: parent.x1,
          y1: parent.y1,
          x2: pt.x,
          y2: pt.y,
          isGrid: parent.isGrid,
          isSplitChild: true,
          isBoundary: parent.isBoundary,
          label: `${decl.left} (split of ${parent.rootLine})`,
        };
        const rightSeg = {
          id: decl.right,
          rootLine: parent.rootLine,
          x1: pt.x,
          y1: pt.y,
          x2: parent.x2,
          y2: parent.y2,
          isGrid: parent.isGrid,
          isSplitChild: true,
          isBoundary: parent.isBoundary,
          label: `${decl.right} (split of ${parent.rootLine})`,
        };
        replaceSeg(decl.target, leftSeg, rightSeg);
      } else if (decl.type === "remove_segment") {
        deleteSeg(decl.segment);
      }
    }

    return order.map((id) => segMap.get(id)).filter(Boolean);
  }

  function findActiveSegment(segId) {
    return computeActiveSegments().find((s) => s.id === segId) || null;
  }

  // ============================================================================
  // Planarization, Coincident Point Merging & .in Export
  // ============================================================================

  /**
   * Build the planarized PFF graph from active creases:
   *  1. Collect all active non-boundary crease segments (respecting splits and
   *     individual segment removals).
   *  2. Compute pairwise intersections (proper, T-junction, collinear overlaps)
   *     and split segments at every crossing.
   *  3. When `mergePoints` is enabled, snap vertices onto nearby segment
   *     interiors (near T-junctions) and transitively cluster coincident points
   *     within `mergeTolerance` via Union-Find:
   *       - Clusters containing a paper corner stay fixed at that corner (0..3).
   *       - Other clusters merge to their centroid (snapping to exact 0/1 if on
   *         the paper boundary).
   *  4. Drop zero-length edges, self-loops, duplicate undirected edges, and
   *     unused non-corner vertices.
   */
  function buildPlanarGraph() {
    const mergeEnabled = state.mergePoints;
    const mergeTol = mergeEnabled ? state.mergeTolerance : EPS;
    const splitTol = Math.max(EPS, mergeTol * 0.5);

    const activeSegs = computeActiveSegments();
    const rawSegments = [];
    for (const seg of activeSegs) {
      if (seg.isBoundary) continue;
      if (state.guideOnlyLines.has(seg.id)) continue;
      if (Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1) <= EPS) continue;
      rawSegments.push({ x1: seg.x1, y1: seg.y1, x2: seg.x2, y2: seg.y2 });
    }

    // 1. Pairwise segment intersections & collinear overlaps
    const splitParams = rawSegments.map(() => [0, 1]);

    for (let i = 0; i < rawSegments.length; i++) {
      const a = rawSegments[i];
      const adx = a.x2 - a.x1;
      const ady = a.y2 - a.y1;
      const lenA = Math.hypot(adx, ady);
      if (lenA <= EPS) continue;

      for (let j = i + 1; j < rawSegments.length; j++) {
        const b = rawSegments[j];
        const bdx = b.x2 - b.x1;
        const bdy = b.y2 - b.y1;
        const lenB = Math.hypot(bdx, bdy);
        if (lenB <= EPS) continue;

        const cross = adx * bdy - ady * bdx;
        const relCross = Math.abs(cross) / (lenA * lenB);

        if (relCross > 1e-10) {
          const rx = b.x1 - a.x1;
          const ry = b.y1 - a.y1;
          const t = (rx * bdy - ry * bdx) / cross;
          const u = (rx * ady - ry * adx) / cross;
          const tTol = splitTol / lenA;
          const uTol = splitTol / lenB;
          if (t >= -tTol && t <= 1 + tTol && u >= -uTol && u <= 1 + uTol) {
            splitParams[i].push(Math.min(1, Math.max(0, t)));
            splitParams[j].push(Math.min(1, Math.max(0, u)));
          }
        } else {
          const dist = Math.abs((b.x1 - a.x1) * ady - (b.y1 - a.y1) * adx) / lenA;
          if (dist <= splitTol) {
            const lenA2 = adx * adx + ady * ady;
            const lenB2 = bdx * bdx + bdy * bdy;
            const t1 = ((b.x1 - a.x1) * adx + (b.y1 - a.y1) * ady) / lenA2;
            const t2 = ((b.x2 - a.x1) * adx + (b.y2 - a.y1) * ady) / lenA2;
            if (t1 > 0 && t1 < 1) splitParams[i].push(t1);
            if (t2 > 0 && t2 < 1) splitParams[i].push(t2);

            const u1 = ((a.x1 - b.x1) * bdx + (a.y1 - b.y1) * bdy) / lenB2;
            const u2 = ((a.x2 - b.x1) * bdx + (a.y2 - b.y1) * bdy) / lenB2;
            if (u1 > 0 && u1 < 1) splitParams[j].push(u1);
            if (u2 > 0 && u2 < 1) splitParams[j].push(u2);
          }
        }
      }
    }

    // 2. Near T-junction snap pass: if an endpoint of one segment lands within
    //    mergeTol of the interior of another segment, split that segment there.
    if (mergeEnabled) {
      const endpoints = [];
      for (const s of rawSegments) {
        endpoints.push({ x: s.x1, y: s.y1 }, { x: s.x2, y: s.y2 });
      }
      for (let i = 0; i < rawSegments.length; i++) {
        const s = rawSegments[i];
        const dx = s.x2 - s.x1;
        const dy = s.y2 - s.y1;
        const len2 = dx * dx + dy * dy;
        const len = Math.sqrt(len2);
        if (len <= EPS) continue;
        for (const p of endpoints) {
          const t = ((p.x - s.x1) * dx + (p.y - s.y1) * dy) / len2;
          if (t <= splitTol / len || t >= 1 - splitTol / len) continue;
          const projX = s.x1 + t * dx;
          const projY = s.y1 + t * dy;
          if (Math.hypot(p.x - projX, p.y - projY) <= mergeTol) {
            splitParams[i].push(t);
          }
        }
      }
    }

    // 3. Collect raw vertices (corners 0..3 first) and raw sub-edges
    const rawVertices = [
      { x: 0, y: 0 }, // 0: LB
      { x: 1, y: 0 }, // 1: RB
      { x: 1, y: 1 }, // 2: RT
      { x: 0, y: 1 }, // 3: LT
    ];
    const rawEdges = [];

    for (let i = 0; i < rawSegments.length; i++) {
      const seg = rawSegments[i];
      const ts = splitParams[i].slice().sort((a, b) => a - b);
      const uniqueTs = [];
      for (const t of ts) {
        if (uniqueTs.length === 0 || t - uniqueTs[uniqueTs.length - 1] > EPS) {
          uniqueTs.push(t);
        }
      }

      for (let k = 0; k + 1 < uniqueTs.length; k++) {
        const tA = uniqueTs[k];
        const tB = uniqueTs[k + 1];
        const xA = seg.x1 + tA * (seg.x2 - seg.x1);
        const yA = seg.y1 + tA * (seg.y2 - seg.y1);
        const xB = seg.x1 + tB * (seg.x2 - seg.x1);
        const yB = seg.y1 + tB * (seg.y2 - seg.y1);
        if (Math.hypot(xB - xA, yB - yA) <= EPS) continue;

        const u = rawVertices.length;
        rawVertices.push({ x: xA, y: yA });
        const v = rawVertices.length;
        rawVertices.push({ x: xB, y: yB });
        rawEdges.push([u, v]);
      }
    }

    // 4. Transitive Union-Find vertex clustering within mergeTol
    const n = rawVertices.length;
    const parent = Array.from({ length: n }, (_, i) => i);
    function find(x) {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    }
    function unite(a, b) {
      const ra = find(a);
      const rb = find(b);
      if (ra === rb) return;
      // Always keep the smaller index as root so corners (0..3) win.
      if (ra < rb) parent[rb] = ra;
      else parent[ra] = rb;
    }

    // Never merge distinct corners (0..3) with each other
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (i < 4 && j < 4) continue;
        if (
          Math.hypot(rawVertices[i].x - rawVertices[j].x, rawVertices[i].y - rawVertices[j].y) <=
          mergeTol
        ) {
          // Guard against merging two different corners transitively
          const ri = find(i);
          const rj = find(j);
          if (ri < 4 && rj < 4 && ri !== rj) continue;
          unite(i, j);
        }
      }
    }

    // Group members by cluster root
    const clusters = new Map();
    for (let i = 0; i < n; i++) {
      const r = find(i);
      if (!clusters.has(r)) clusters.set(r, []);
      clusters.get(r).push(i);
    }

    // Compute representative coordinates per cluster (corners stay exact)
    const clusterCoords = new Map();
    for (const [root, members] of clusters.entries()) {
      if (root < 4) {
        clusterCoords.set(root, { x: rawVertices[root].x, y: rawVertices[root].y });
      } else {
        let sx = 0;
        let sy = 0;
        for (const m of members) {
          sx += rawVertices[m].x;
          sy += rawVertices[m].y;
        }
        let cx = sx / members.length;
        let cy = sy / members.length;
        // Snap near-boundary merged vertices cleanly onto [0, 1]
        if (Math.abs(cx) <= mergeTol) cx = 0;
        else if (Math.abs(cx - 1) <= mergeTol) cx = 1;
        if (Math.abs(cy) <= mergeTol) cy = 0;
        else if (Math.abs(cy - 1) <= mergeTol) cy = 1;
        clusterCoords.set(root, { x: cx, y: cy });
      }
    }

    // Count non-corner duplicates merged (excluding exact corner reuse counting twice)
    let mergedCount = 0;
    for (const [, members] of clusters.entries()) {
      if (members.length > 1) {
        mergedCount += members.length - 1;
      }
    }

    // 5. Remap edges, deduplicate, drop self-loops & zero-length edges, prune unused vertices
    const usedClusters = new Set([0, 1, 2, 3]);
    const prelimEdges = [];
    const seenEdgeKeys = new Set();

    for (const [ru, rv] of rawEdges) {
      const cu = find(ru);
      const cv = find(rv);
      if (cu === cv) continue;
      const pu = clusterCoords.get(cu);
      const pv = clusterCoords.get(cv);
      if (Math.hypot(pv.x - pu.x, pv.y - pu.y) <= mergeTol) continue;
      const key = cu < cv ? `${cu}-${cv}` : `${cv}-${cu}`;
      if (seenEdgeKeys.has(key)) continue;
      seenEdgeKeys.add(key);
      usedClusters.add(cu);
      usedClusters.add(cv);
      prelimEdges.push([cu, cv]);
    }

    // Compact vertex indices: 0..3 are guaranteed LB, RB, RT, LT
    const finalVertices = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ];
    const clusterToFinal = new Map([
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 3],
    ]);

    const sortedNonCornerRoots = Array.from(usedClusters)
      .filter((r) => r >= 4)
      .sort((a, b) => a - b);
    for (const root of sortedNonCornerRoots) {
      clusterToFinal.set(root, finalVertices.length);
      finalVertices.push(clusterCoords.get(root));
    }

    const finalEdges = prelimEdges.map(([cu, cv]) => [
      clusterToFinal.get(cu),
      clusterToFinal.get(cv),
    ]);

    return {
      numCorners: 4,
      vertices: finalVertices,
      edges: finalEdges,
      mergedCount,
    };
  }

  function generateInText(coordScale = 1) {
    const graph = buildPlanarGraph();
    const s = Number.isFinite(coordScale) && coordScale > 0 ? coordScale : 1;
    const out = [];
    out.push(`${graph.numCorners} ${graph.vertices.length}`);
    for (const v of graph.vertices) {
      out.push(`${formatCoord(v.x * s)} ${formatCoord(v.y * s)}`);
    }
    out.push(`${graph.edges.length}`);
    for (const [u, v] of graph.edges) {
      out.push(`${u} ${v}`);
    }
    return { text: out.join("\n") + "\n", graph };
  }

  function generateOriText() {
    if (state.lastOri && state.lastOri.trim()) {
      return state.lastOri;
    }
    const defines = [];
    const stmts = [];
    const constructs = [];
    for (const d of state.declarations) {
      if (d.type === "point" && d.kind === "grid") {
        defines.push(`DEFINE ${d.name} = ${d.a} ${d.b} ${d.c} ${d.d}`);
      } else if (d.type === "point" && d.kind === "intersect") {
        stmts.push(`${d.name} = intersect ${d.l1} ${d.l2}`);
      } else if (d.type === "line") {
        stmts.push(`${d.name} = ${d.fold} ${d.args.join(" ")}`);
      } else if (d.type === "split") {
        constructs.push(`CONSTRUCT isColinear ${d.point} ${d.root_line || d.target}`);
      }
    }
    const all = [...defines, ...stmts, ...constructs];
    return all.length ? all.join("\n") + "\n" : "; Empty construction\n";
  }

  function downloadTextFile(filename, text) {
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ============================================================================
  // Backend Communication (/api/health, /api/fold, /api/split, /api/solve)
  // ============================================================================

  async function checkBackendHealth() {
    try {
      const resp = await fetch("/api/health");
      const data = await resp.json();
      const foldOk = Boolean(data.ok && data.origami_query && data.z3);
      const cppOk = Boolean(data.cpp_solver);
      if (foldOk && cppOk) {
        els.backendStatus.className = "status-pill status-ok";
        els.backendStatus.querySelector(".status-text").textContent = "Z3 + C++ Solver Ready";
      } else if (foldOk) {
        els.backendStatus.className = "status-pill status-ok";
        els.backendStatus.querySelector(".status-text").textContent = "Z3 Ready (C++ solver missing)";
      } else {
        els.backendStatus.className = "status-pill status-warn";
        const missing = !data.origami_query ? "origami-query missing" : "z3 missing";
        els.backendStatus.querySelector(".status-text").textContent = `Validator offline (${missing})`;
      }
    } catch {
      els.backendStatus.className = "status-pill status-warn";
      els.backendStatus.querySelector(".status-text").textContent = "Server unreachable";
    }
  }

  async function requestFoldValidation(declarations, newFold = null) {
    const resp = await fetch("/api/fold", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ declarations, fold: newFold }),
    });
    const data = await resp.json();
    return { status: resp.status, data };
  }

  async function requestSplitValidation(declarations, splitSpec) {
    const resp = await fetch("/api/split", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ declarations, split: splitSpec }),
    });
    const data = await resp.json();
    return { status: resp.status, data };
  }

  function resolveSolveEngineParams(sel = state.solveEngine) {
    switch (sel) {
      case "cegar_nolearn":
        return { engine: "cegar", learn: false, encoding: "int", label: "CEGAR (no-learn)" };
      case "mono_int":
        return { engine: "mono", learn: true, encoding: "int", label: "Mono SMT (int)" };
      case "mono_real":
        return { engine: "mono", learn: true, encoding: "real", label: "Mono SMT (real)" };
      case "mono_real_sym":
        return { engine: "mono", learn: true, encoding: "real_sym", label: "Mono SMT (real_sym)" };
      case "cegar":
      default:
        return { engine: "cegar", learn: true, encoding: "int", label: "CEGAR" };
    }
  }

  /**
   * Run the integrated C++ flat-foldability / M/V solver (`bin/main --solve-json`)
   * via POST /api/solve and render the resulting M/V edges, face layers, and any
   * layer-ordering conflict cycle on `#layer-mv`.
   */
  async function solve(pattern = null) {
    if (state.busy) return null;
    const exported = pattern || generateInText();
    const inText = typeof exported === "string" ? exported : exported.in_text || exported.text;
    const edgeCount = exported.graph ? exported.graph.edges.length : null;
    if (edgeCount === 0) {
      showToast("Add at least one crease before running the solver.", "info", 2800);
      return null;
    }

    const engParams = resolveSolveEngineParams();
    state.busy = true;
    updateUndoButtons();
    showToast(
      `Running C++ solver (${state.solveMode === "global" ? `Global · ${engParams.label}` : "Local M/V"})…`,
      "info",
      20000
    );

    try {
      const resp = await fetch("/api/solve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          in_text: inText,
          mode: state.solveMode,
          engine: engParams.engine,
          learn: engParams.learn,
          encoding: engParams.encoding,
          extend: state.solveExtend,
          max_iters: 64,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        showToast(
          `Solver error (${resp.status}): ${data.message || data.error || "unknown error"}`,
          "error",
          5500
        );
        return null;
      }

      state.solveResult = data;
      state.mvAssignments = Array.isArray(data.assignments) ? data.assignments : [];
      state.print3dMode = data.foldable === true ? "folded" : "plate";
      render();

      if (data.status === "FOLDABLE") {
        const detail =
          data.engine === "mono"
            ? `monolithic/${data.encoding || "int"}`
            : `assignment #${data.iterations || 1}`;
        showToast(`FOLDABLE! (${data.num_faces} faces, ${detail})`, "success", 4000);
      } else if (data.status === "MV_SAT") {
        showToast("Local M/V assignment found (global foldability not tested).", "success", 3500);
      } else if (data.status === "NOT_GLOBALLY_FOLDABLE") {
        const cCount = (data.cycle_creases || []).length;
        const detail =
          data.engine === "mono"
            ? "monolithic UNSAT"
            : `${data.iterations || 0} candidate(s) checked; ${cCount} conflicting crease(s) highlighted`;
        showToast(`Not globally flat-foldable (${detail}).`, "error", 5500);
      } else if (data.status === "UNSAT") {
        showToast("UNSAT: no local M/V assignment satisfies Maekawa / Kawasaki.", "error", 5000);
      } else {
        showToast(`Solver returned ${data.status}: ${data.message || ""}`, "error", 5500);
      }
      return data;
    } catch (err) {
      showToast(`Failed to reach /api/solve: ${err.message}`, "error", 5000);
      return null;
    } finally {
      state.busy = false;
      updateUndoButtons();
    }
  }

  // ============================================================================
  // State Mutations, Undo/Redo, Split & Optimistic Validation
  // ============================================================================

  function takeSnapshot() {
    return {
      declarations: state.declarations.map((d) => ({
        ...d,
        args: d.args ? [...d.args] : undefined,
      })),
      guideOnlyLines: Array.from(state.guideOnlyLines),
    };
  }

  function pushUndo() {
    state.undoStack.push(takeSnapshot());
    if (state.undoStack.length > 60) state.undoStack.shift();
    state.redoStack = [];
    updateUndoButtons();
  }

  function updateUndoButtons() {
    els.btnUndo.disabled = state.undoStack.length === 0 || state.busy;
    els.btnRedo.disabled = state.redoStack.length === 0 || state.busy;
    els.btnSolve.disabled = state.busy;
    els.btnSolvePanel.disabled = state.busy;
    els.btnSplitAll.disabled = state.busy;
    const canExport3d = canRun3dExport();
    els.btnExport3d.disabled = !canExport3d || state.busy;
    els.btnPreview3d.disabled = !canExport3d || state.busy;
    els.btnDownload3dModal.disabled = !canExport3d || state.busy;
  }

  function canRun3dExport() {
    const res = state.solveResult;
    if (!res || !res.ok) return false;
    if (state.print3dMode === "folded") {
      return res.foldable === true && Array.isArray(res.faces) && res.faces.length > 0;
    }
    if (state.print3dMode === "fold3d") {
      return Array.isArray(res.faces) && res.faces.length > 0;
    }
    return Array.isArray(res.points) && res.points.length >= 3;
  }

  async function download3dMesh() {
    if (!canRun3dExport() || state.busy) return;
    const foldJson = { ...state.solveResult };
    delete foldJson.assignments;

    const payload = {
      fold_json: foldJson,
      mode: state.print3dMode,
      format: state.print3dFormat,
      size: Number(state.print3dSize) || 100,
      connect_hinges: Boolean(state.print3dConnectHinges),
    };
    if (state.print3dMode === "folded") {
      payload.layer_thickness = Number(state.print3dThickness) || 0.4;
    } else if (state.print3dMode === "fold3d") {
      const curlVal = Number(state.print3dCurl);
      if (Number.isFinite(curlVal)) {
        payload.curl = curlVal;
      }
      const anglesSpec = (state.print3dAngles || "").trim();
      if (anglesSpec) {
        payload.angles = anglesSpec;
      }
    } else {
      payload.base_thickness = Number(state.print3dBaseThickness) || 2.0;
    }

    state.busy = true;
    updateUndoButtons();
    showToast(`Generating 3D mesh (${state.print3dMode}, ${state.print3dFormat})…`, "info", 15000);

    try {
      const resp = await fetch("/api/print3d", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) {
        let msg = `HTTP ${resp.status}`;
        try {
          const errData = await resp.json();
          msg = errData.message || errData.error || msg;
        } catch {
          // ignore non-JSON body
        }
        showToast(`3D export failed: ${msg}`, "error", 5500);
        return;
      }

      const blob = await resp.blob();
      const disp = resp.headers.get("Content-Disposition") || "";
      const match = disp.match(/filename="([^"]+)"/);
      const ext = state.print3dFormat === "obj" ? "obj" : "stl";
      const filename = match ? match[1] : `origami_${state.print3dMode}.${ext}`;

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      const tris = resp.headers.get("X-Origami-Triangles");
      const bbox = resp.headers.get("X-Origami-Bbox");
      const tears = Number(resp.headers.get("X-Origami-Tearing-Warnings") || 0);
      const details = [
        tris ? `${tris} tris` : "",
        bbox || "",
        tears > 0 ? `${tears} tearing warning(s)` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      showToast(
        details ? `Downloaded ${filename} (${details})` : `Downloaded ${filename}`,
        tears > 0 ? "info" : "success",
        tears > 0 ? 5500 : 4000
      );
    } catch (err) {
      showToast(`Failed to reach /api/print3d: ${err.message}`, "error", 5000);
    } finally {
      state.busy = false;
      updateUndoButtons();
    }
  }

  function collectAllUsedNames(declarations = state.declarations) {
    const used = new Set(["LB", "RB", "RT", "LT"]);
    for (const d of declarations) {
      if (d.name) used.add(d.name);
      if (d.line) used.add(d.line);
      if (d.left) used.add(d.left);
      if (d.right) used.add(d.right);
    }
    return used;
  }

  function nextUniqueName(prefix, declarations = state.declarations) {
    const used = collectAllUsedNames(declarations);
    let idx = 1;
    while (used.has(`${prefix}${idx}`)) idx++;
    return `${prefix}${idx}`;
  }

  function nextSplitChildNames(baseId, declarations = state.declarations) {
    const used = collectAllUsedNames(declarations);
    const cleanBase = baseId.replace(/_\d+$/, "");
    let idx = 1;
    while (used.has(`${cleanBase}_${idx}`)) idx++;
    const left = `${cleanBase}_${idx}`;
    used.add(left);
    while (used.has(`${cleanBase}_${idx}`)) idx++;
    const right = `${cleanBase}_${idx}`;
    return [left, right];
  }

  function hasDeclarationName(name, declarations = state.declarations) {
    if (CORNERS[name]) return true;
    return declarations.some((d) => d.name === name);
  }

  async function revalidateAll(declarations, guideOnlySet, { silent = false } = {}) {
    state.busy = true;
    updateUndoButtons();
    try {
      const { data } = await requestFoldValidation(declarations, null);
      if (!data.valid) {
        if (!silent) showToast(`Validation failed: ${data.message || data.reason}`, "error", 5000);
        return false;
      }
      state.declarations = declarations;
      state.guideOnlyLines = new Set(guideOnlySet);
      state.lines = data.lines || {};
      state.points = { ...CORNERS, ...(data.points || {}) };
      state.lastOri = data.ori || "";
      state.mvAssignments = null;
      state.solveResult = null;
      if (state.selectedSegmentId && !findActiveSegment(state.selectedSegmentId)) {
        state.selectedSegmentId = null;
      }
      render();
      return true;
    } catch (err) {
      showToast(`Network error: ${err.message}`, "error", 5000);
      return false;
    } finally {
      state.busy = false;
      updateUndoButtons();
    }
  }

  function clipRayToUnitSquare(x0, y0, dx, dy) {
    let tMin = -Infinity;
    let tMax = Infinity;
    const tests = [
      [-dx, x0],
      [dx, 1 - x0],
      [-dy, y0],
      [dy, 1 - y0],
    ];
    for (const [p, q] of tests) {
      if (Math.abs(p) <= 1e-12) {
        if (q < -1e-12) return null;
      } else {
        const t = q / p;
        if (p < 0) {
          if (t > tMin) tMin = t;
        } else {
          if (t < tMax) tMax = t;
        }
      }
    }
    if (tMin > tMax) return null;
    const x1 = x0 + tMin * dx;
    const y1 = y0 + tMin * dy;
    const x2 = x0 + tMax * dx;
    const y2 = y0 + tMax * dy;
    if (Math.hypot(x2 - x1, y2 - y1) <= 1e-5) return null;
    const onBorder =
      (Math.abs(x1) <= 1e-6 && Math.abs(x2) <= 1e-6) ||
      (Math.abs(x1 - 1) <= 1e-6 && Math.abs(x2 - 1) <= 1e-6) ||
      (Math.abs(y1) <= 1e-6 && Math.abs(y2) <= 1e-6) ||
      (Math.abs(y1 - 1) <= 1e-6 && Math.abs(y2 - 1) <= 1e-6);
    if (onBorder) return null;
    return { x1, y1, x2, y2 };
  }

  function resolvePointPickCoords(pick) {
    if (!pick) return null;
    if (pick.coords) return pick.coords;
    if (state.points[pick.name]) return state.points[pick.name];
    if (pick.gridSpec) {
      return {
        x: pick.gridSpec.a / pick.gridSpec.b,
        y: pick.gridSpec.c / pick.gridSpec.d,
      };
    }
    return null;
  }

  function applyBypassFold() {
    if (state.picks.length !== 2) return;
    const p1 = resolvePointPickCoords(state.picks[0]);
    const p2 = resolvePointPickCoords(state.picks[1]);
    if (!p1 || !p2) {
      showToast("Could not resolve picked point coordinates.", "error", 2500);
      state.picks = [];
      render();
      return;
    }
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    if (Math.hypot(dx, dy) <= 1e-6) {
      showToast("Pick two distinct points.", "error", 2200);
      state.picks = [];
      render();
      return;
    }

    let seg = null;
    let id = "";
    let label = "";
    const n1 = state.picks[0].name;
    const n2 = state.picks[1].name;

    if (state.tool === "fold1") {
      // O1 (Bypass Z3): finite segment from P1 to P2, NO extension past endpoints
      seg = { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
      id = nextUniqueName("F1");
      label = `${id} (O1 seg ${n1}→${n2})`;
    } else if (state.tool === "fold2") {
      // O2 (Bypass Z3): perpendicular bisector of P1 and P2 clipped to paper
      const midX = (p1.x + p2.x) * 0.5;
      const midY = (p1.y + p2.y) * 0.5;
      seg = clipRayToUnitSquare(midX, midY, -dy, dx);
      if (!seg) {
        showToast("Perpendicular bisector lies outside the paper.", "error", 2500);
        state.picks = [];
        render();
        return;
      }
      id = nextUniqueName("F2");
      label = `${id} (O2 perp ${n1}↔${n2})`;
    } else {
      return;
    }

    pushUndo();
    state.declarations.push({
      type: "crease",
      line: id,
      seg,
      label,
      isGrid: false,
    });
    state.picks = [];
    state.solveResult = null;
    state.mvAssignments = null;
    render();
    showToast(`Created ${label} (Bypass Z3)`, "success", 2000);
  }

  async function applyCurrentTool() {
    if (state.bypassZ3 && (state.tool === "fold1" || state.tool === "fold2")) {
      applyBypassFold();
      return;
    }
    if (state.tool === "split") {
      await applySplit();
    } else {
      await applyCurrentFold();
    }
  }

  async function applySplit() {
    if (state.picks.length !== 2 || state.busy) return;
    const segPick = state.picks[0];
    const ptPick = state.picks[1];

    const targetSeg = findActiveSegment(segPick.name);
    if (!targetSeg) {
      state.picks = [];
      showToast(`Segment '${segPick.name}' is no longer active.`, "error", 3500);
      render();
      return;
    }

    const prevSnapshot = takeSnapshot();
    const baseDecls = prevSnapshot.declarations.slice();
    const nextGuideOnly = new Set(state.guideOnlyLines);

    // Materialize picked grid point if not yet declared
    let pointName = ptPick.name;
    if (ptPick.gridSpec) {
      const { name, a, b, c, d } = ptPick.gridSpec;
      if (!hasDeclarationName(name, baseDecls)) {
        baseDecls.push({ type: "point", name, kind: "grid", a, b, c, d });
      }
      pointName = name;
    }

    const [leftName, rightName] = nextSplitChildNames(targetSeg.id, baseDecls);
    const splitSpec = {
      target: targetSeg.id,
      root_line: targetSeg.rootLine,
      point: pointName,
      left: leftName,
      right: rightName,
      segment: {
        x1: targetSeg.x1,
        y1: targetSeg.y1,
        x2: targetSeg.x2,
        y2: targetSeg.y2,
      },
    };

    state.busy = true;
    updateUndoButtons();
    showToast(`Validating split of ${targetSeg.id} at ${pointName} (Z3)…`, "info", 15000);

    try {
      const { data } = await requestSplitValidation(baseDecls, splitSpec);
      if (!data.valid) {
        state.picks = [];
        showToast(`Invalid split (${data.reason || "UNSAT"}): ${data.message}`, "error", 5500);
        render();
        return;
      }

      pushUndo();
      const splitDecl = {
        type: "split",
        target: targetSeg.id,
        root_line: targetSeg.rootLine,
        point: pointName,
        left: leftName,
        right: rightName,
      };
      // Inherit guide-only status if the split parent was a guide; remove parent flag
      if (nextGuideOnly.has(targetSeg.id)) {
        nextGuideOnly.delete(targetSeg.id);
        nextGuideOnly.add(leftName);
        nextGuideOnly.add(rightName);
      }

      state.declarations = [...baseDecls, splitDecl];
      state.guideOnlyLines = nextGuideOnly;
      state.lines = data.lines || state.lines;
      state.points = { ...CORNERS, ...(data.points || state.points) };
      state.lastOri = data.ori || "";
      state.mvAssignments = null;
      state.solveResult = null;
      state.selectedSegmentId = null;
      state.picks = [];

      showToast(
        `Split ${targetSeg.id} → ${leftName} & ${rightName} (original removed)`,
        "success",
        2800
      );
      render();
    } catch (err) {
      state.picks = [];
      showToast(`Split validation failed: ${err.message}`, "error", 5000);
      render();
    } finally {
      state.busy = false;
      updateUndoButtons();
    }
  }

  /**
   * Batch action: find every interior crossing between active interior segments,
   * create symbolic `intersect` points where needed, split all long folds into
   * independent sub-segments (eliminating the originals), and validate the whole
   * batch via Z3 in one Undo-able step.
   */
  async function splitAllAtCrossings() {
    if (state.busy) return;
    const activeSegs = computeActiveSegments().filter(
      (s) => !s.isBoundary && !state.guideOnlyLines.has(s.id)
    );
    if (activeSegs.length < 2) {
      showToast("Need at least 2 active interior creases to find crossings.", "info", 3000);
      return;
    }

    const baseDecls = takeSnapshot().declarations;
    const nextGuideOnly = new Set(state.guideOnlyLines);

    // Track known points (name -> {x, y}) including newly queued intersect points
    const knownPoints = new Map(Object.entries(state.points).map(([k, v]) => [k, { ...v }]));

    function findExistingPointNear(x, y) {
      for (const [name, p] of knownPoints.entries()) {
        if (Math.hypot(p.x - x, p.y - y) <= 1e-6) return name;
      }
      return null;
    }

    // For each active segment, collect interior crossing points: [{ t, pointName }]
    const crossingsPerSeg = new Map(activeSegs.map((s) => [s.id, []]));

    for (let i = 0; i < activeSegs.length; i++) {
      const a = activeSegs[i];
      const adx = a.x2 - a.x1;
      const ady = a.y2 - a.y1;
      const lenA = Math.hypot(adx, ady);
      if (lenA <= 1e-7) continue;

      for (let j = i + 1; j < activeSegs.length; j++) {
        const b = activeSegs[j];
        const bdx = b.x2 - b.x1;
        const bdy = b.y2 - b.y1;
        const lenB = Math.hypot(bdx, bdy);
        if (lenB <= 1e-7) continue;

        const cross = adx * bdy - ady * bdx;
        if (Math.abs(cross) / (lenA * lenB) <= 1e-9) continue;

        const rx = b.x1 - a.x1;
        const ry = b.y1 - a.y1;
        const t = (rx * bdy - ry * bdx) / cross;
        const u = (rx * ady - ry * adx) / cross;

        const tTol = 1e-6 / lenA;
        const uTol = 1e-6 / lenB;
        if (t < -tTol || t > 1 + tTol || u < -uTol || u > 1 + uTol) continue;

        const tStrict = t > 1e-6 / lenA && t < 1 - 1e-6 / lenA;
        const uStrict = u > 1e-6 / lenB && u < 1 - 1e-6 / lenB;
        if (!tStrict && !uStrict) continue; // Only touch at shared endpoints

        const ix = a.x1 + t * adx;
        const iy = a.y1 + t * ady;
        let ptName = findExistingPointNear(ix, iy);
        if (!ptName) {
          ptName = nextUniqueName("p", baseDecls);
          baseDecls.push({ type: "point", name: ptName, kind: "intersect", l1: a.rootLine, l2: b.rootLine });
          knownPoints.set(ptName, { x: ix, y: iy });
        }

        if (tStrict) crossingsPerSeg.get(a.id).push({ t, pointName: ptName });
        if (uStrict) crossingsPerSeg.get(b.id).push({ t: u, pointName: ptName });
      }
    }

    // Chain split declarations for every segment that has interior crossings
    let splitCount = 0;
    for (const seg of activeSegs) {
      const list = crossingsPerSeg.get(seg.id);
      if (!list || list.length === 0) continue;
      list.sort((a, b) => a.t - b.t);

      const deduped = [];
      for (const item of list) {
        if (deduped.length === 0 || item.t - deduped[deduped.length - 1].t > 1e-6) {
          deduped.push(item);
        }
      }

      let currentTarget = seg.id;
      for (const item of deduped) {
        const [leftName, rightName] = nextSplitChildNames(seg.id, baseDecls);
        baseDecls.push({
          type: "split",
          target: currentTarget,
          root_line: seg.rootLine,
          point: item.pointName,
          left: leftName,
          right: rightName,
        });
        currentTarget = rightName;
        splitCount++;
      }
    }

    if (splitCount === 0) {
      showToast("All crossings are already split!", "info", 2400);
      return;
    }

    showToast(`Validating ${splitCount} split(s) across all crossings with Z3…`, "info", 20000);
    pushUndo();
    const ok = await revalidateAll(baseDecls, nextGuideOnly);
    if (ok) {
      showToast(`Separated all long folds (${splitCount} validated splits)!`, "success", 3200);
    } else {
      // Roll back undo entry if Z3 rejected
      state.undoStack.pop();
      updateUndoButtons();
    }
  }

  function removeSegment(segId) {
    if (state.busy) return;
    const seg = findActiveSegment(segId);
    if (!seg) return;
    pushUndo();
    state.declarations.push({ type: "remove_segment", segment: segId });
    state.guideOnlyLines.delete(segId);
    if (state.selectedSegmentId === segId) state.selectedSegmentId = null;
    state.mvAssignments = null;
    showToast(`Removed segment ${segId}`, "info", 2000);
    render();
  }

  async function applyCurrentFold() {
    const toolDef = TOOLS[state.tool];
    if (!toolDef || !toolDef.slots.length) return;
    if (state.picks.length !== toolDef.slots.length || state.busy) return;

    const prevSnapshot = takeSnapshot();
    const baseDecls = prevSnapshot.declarations.slice();
    const nextGuideOnly = new Set(state.guideOnlyLines);

    // Materialize any picked grid points, grid lines, or paper-border lines not yet declared
    const argNames = [];
    for (const pick of state.picks) {
      if (pick.gridSpec) {
        const { name, a, b, c, d } = pick.gridSpec;
        if (!hasDeclarationName(name, baseDecls)) {
          baseDecls.push({ type: "point", name, kind: "grid", a, b, c, d });
        }
        argNames.push(name);
      } else if (pick.borderSpec) {
        const { name, p1, p2 } = pick.borderSpec;
        if (!hasDeclarationName(name, baseDecls)) {
          baseDecls.push({ type: "line", name, fold: "fold1", args: [p1, p2] });
          nextGuideOnly.add(name);
        }
        argNames.push(name);
      } else if (pick.gridLineSpec) {
        const { name, p1, p2 } = pick.gridLineSpec;
        for (const pt of [p1, p2]) {
          if (!hasDeclarationName(pt.name, baseDecls)) {
            baseDecls.push({ type: "point", name: pt.name, kind: "grid", a: pt.a, b: pt.b, c: pt.c, d: pt.d });
          }
        }
        if (!hasDeclarationName(name, baseDecls)) {
          baseDecls.push({ type: "line", name, fold: "fold1", args: [p1.name, p2.name] });
          if (!isGridLineCreased(pick.gridLineSpec.gridId)) {
            nextGuideOnly.add(name);
          }
        }
        argNames.push(name);
      } else if (pick.rootLine) {
        // When a split sub-segment is picked as a line operand for O3–O7 / intersect,
        // pass its underlying symbolic root line (or materialize if it's a grid crease).
        argNames.push(pick.rootLine);
      } else {
        argNames.push(pick.name);
      }
    }

    const op = toolDef.op(state.solutionIndex);
    const newName = nextUniqueName(toolDef.prefix, baseDecls);

    let newDecl;
    if (state.tool === "intersect") {
      newDecl = { type: "point", name: newName, kind: "intersect", l1: argNames[0], l2: argNames[1] };
    } else {
      newDecl = { type: "line", name: newName, fold: op, args: argNames };
    }

    const optimisticDecls = [...baseDecls, newDecl];
    state.busy = true;
    updateUndoButtons();
    showToast(`Validating ${newName} = ${op} ${argNames.join(" ")}…`, "info", 15000);

    try {
      const { data } = await requestFoldValidation(baseDecls, {
        name: newName,
        op,
        args: argNames,
      });

      if (!data.valid) {
        state.picks = [];
        const label = state.tool === "intersect" ? "Invalid intersection" : "Invalid fold";
        showToast(`${label} (${data.reason || "UNSAT"}): ${data.message || "no solution"}`, "error", 5500);
        render();
        return;
      }

      pushUndo();
      state.declarations = optimisticDecls;
      state.guideOnlyLines = nextGuideOnly;
      state.lines = data.lines || {};
      state.points = { ...CORNERS, ...(data.points || {}) };
      state.lastOri = data.ori || "";
      state.mvAssignments = null;
      state.solveResult = null;

      let offPaper = false;
      if (newDecl.type === "line" && state.lines[newName]) {
        const clipped = clipInfiniteLineToUnitSquare(
          state.lines[newName].x1,
          state.lines[newName].y1,
          state.lines[newName].x2,
          state.lines[newName].y2
        );
        if (!clipped) {
          offPaper = true;
        } else if (isSegmentOnBoundary(clipped)) {
          state.guideOnlyLines.add(newName);
        }
      }

      state.picks = [];
      if (offPaper) {
        showToast(
          `Created ${newName} (${op}) — note: this fold line lies outside [0,1]² so it is not visible on the paper (try another solution branch).`,
          "info",
          5000
        );
      } else {
        showToast(`Created ${newName} (${op})`, "success", 2200);
      }
      render();
    } catch (err) {
      state.picks = [];
      showToast(`Validation request failed: ${err.message}`, "error", 5000);
      render();
    } finally {
      state.busy = false;
      updateUndoButtons();
    }
  }

  function isGridLineCreased(id) {
    return state.declarations.some((d) => d.type === "crease" && d.line === id);
  }

  function toggleGridCrease(id, seg = null, label = null) {
    if (!id) return;
    pushUndo();
    const idx = state.declarations.findIndex((d) => d.type === "crease" && d.line === id);
    if (idx >= 0) {
      // Also clean up any split/remove_segment declarations that targeted this grid crease
      const toDrop = collectDependents(idx);
      state.declarations = state.declarations.filter((_, i) => !toDrop.has(i));
      showToast(`Removed grid crease ${label || id}`, "info", 1800);
    } else {
      const decl = { type: "crease", line: id };
      if (seg) {
        decl.seg = { x1: seg.x1, y1: seg.y1, x2: seg.x2, y2: seg.y2 };
        decl.label = label || id;
        decl.isGrid = true;
      }
      state.declarations.push(decl);
      showToast(`Marked ${label || id} as crease`, "success", 1800);
    }
    state.mvAssignments = null;
    render();
  }

  function collectDependents(declIndex) {
    const target = state.declarations[declIndex];
    if (!target) return new Set([declIndex]);
    const removedNames = new Set();
    if (target.name) removedNames.add(target.name);
    if (target.type === "crease") removedNames.add(target.line);
    if (target.type === "split") {
      removedNames.add(target.left);
      removedNames.add(target.right);
    }
    const removedIndices = new Set([declIndex]);

    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < state.declarations.length; i++) {
        if (removedIndices.has(i)) continue;
        const d = state.declarations[i];
        let deps = [];
        if (d.type === "line") deps = d.args || [];
        else if (d.type === "point" && d.kind === "intersect") deps = [d.l1, d.l2];
        else if (d.type === "crease") deps = [d.line];
        else if (d.type === "split") deps = [d.target, d.root_line, d.point].filter(Boolean);
        else if (d.type === "remove_segment") deps = [d.segment];

        if (deps.some((ref) => removedNames.has(ref))) {
          removedIndices.add(i);
          if (d.name) removedNames.add(d.name);
          if (d.left) removedNames.add(d.left);
          if (d.right) removedNames.add(d.right);
          changed = true;
        }
      }
    }
    return removedIndices;
  }

  async function deleteDeclaration(idx) {
    if (state.busy) return;
    const toRemove = collectDependents(idx);
    const remaining = state.declarations.filter((_, i) => !toRemove.has(i));
    const nextGuide = new Set(
      Array.from(state.guideOnlyLines).filter((name) =>
        remaining.some((d) => d.name === name || d.left === name || d.right === name)
      )
    );
    pushUndo();
    const ok = await revalidateAll(remaining, nextGuide);
    if (ok) {
      const extra = toRemove.size - 1;
      showToast(
        extra > 0 ? `Deleted item and ${extra} dependent declaration(s)` : "Deleted declaration",
        "info",
        2200
      );
    }
  }

  async function undo() {
    if (!state.undoStack.length || state.busy) return;
    state.redoStack.push(takeSnapshot());
    const snap = state.undoStack.pop();
    state.picks = [];
    state.selectedSegmentId = null;
    await revalidateAll(snap.declarations, new Set(snap.guideOnlyLines));
  }

  async function redo() {
    if (!state.redoStack.length || state.busy) return;
    state.undoStack.push(takeSnapshot());
    const snap = state.redoStack.pop();
    state.picks = [];
    state.selectedSegmentId = null;
    await revalidateAll(snap.declarations, new Set(snap.guideOnlyLines));
  }

  async function clearAll() {
    if (state.declarations.length === 0 || state.busy) return;
    pushUndo();
    state.picks = [];
    state.selectedGridLine = null;
    state.selectedSegmentId = null;
    await revalidateAll([], new Set());
    showToast("Cleared construction", "info", 1800);
  }

  // ============================================================================
  // Sample Presets
  // ============================================================================

  const PRESETS = {
    thirds: {
      declarations: [
        { type: "line", name: "Lright", fold: "fold1", args: ["RT", "RB"] },
        { type: "line", name: "Lmidvert", fold: "fold2", args: ["RT", "LT"] },
        { type: "line", name: "Lcross", fold: "fold5_2", args: ["LT", "RT", "Lmidvert"] },
        { type: "line", name: "Lleft", fold: "fold1", args: ["LT", "LB"] },
        { type: "line", name: "Ltop", fold: "fold1", args: ["LT", "RT"] },
        { type: "point", name: "pltemp", kind: "intersect", l1: "Lcross", l2: "Lleft" },
        { type: "line", name: "Lperp", fold: "fold2", args: ["pltemp", "RT"] },
        { type: "point", name: "pthird1", kind: "intersect", l1: "Ltop", l2: "Lperp" },
        { type: "line", name: "Lotherthird", fold: "fold2", args: ["pthird1", "RT"] },
        { type: "point", name: "pthird2", kind: "intersect", l1: "Ltop", l2: "Lotherthird" },
      ],
      guideOnly: ["Lright", "Lleft", "Ltop"],
    },
    simplefold6: {
      declarations: [
        { type: "line", name: "Lbot", fold: "fold1", args: ["LB", "RB"] },
        { type: "line", name: "Lright", fold: "fold1", args: ["RT", "RB"] },
        { type: "line", name: "L3", fold: "fold6_2", args: ["RT", "Lbot", "LB", "Lright"] },
      ],
      guideOnly: ["Lbot", "Lright"],
    },
    waterbomb: {
      declarations: [
        { type: "line", name: "Ldiag1", fold: "fold1", args: ["LB", "RT"] },
        { type: "line", name: "Ldiag2", fold: "fold1", args: ["LT", "RB"] },
        { type: "line", name: "LmidV", fold: "fold2", args: ["LB", "RB"] },
        { type: "line", name: "LmidH", fold: "fold2", args: ["LB", "LT"] },
      ],
      guideOnly: [],
    },
  };

  async function loadPreset(key) {
    const preset = PRESETS[key];
    if (!preset || state.busy) return;
    pushUndo();
    state.picks = [];
    state.selectedGridLine = null;
    state.selectedSegmentId = null;
    showToast(`Loading preset '${key}'…`, "info", 10000);
    const ok = await revalidateAll(
      preset.declarations.map((d) => ({ ...d, args: d.args ? [...d.args] : undefined })),
      new Set(preset.guideOnly)
    );
    if (ok) showToast(`Loaded preset '${key}'`, "success", 2200);
  }

  async function loadTestFilePreset(filename) {
    if (!filename || state.busy) return;
    state.busy = true;
    updateUndoButtons();
    showToast(`Loading test_files/${filename}…`, "info", 8000);
    try {
      const resp = await fetch(`/api/test-file?name=${encodeURIComponent(filename)}`);
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        showToast(`Failed to load ${filename}: ${data.message || resp.status}`, "error", 4500);
        return;
      }
      const tokens = (data.in_text || "").trim().split(/\s+/);
      let idx = 0;
      const numCorners = parseInt(tokens[idx++], 10);
      const numPoints = parseInt(tokens[idx++], 10);
      const pts = [];
      for (let i = 0; i < numPoints; i++) {
        const x = parseFloat(tokens[idx++]);
        const y = parseFloat(tokens[idx++]);
        pts.push({ x, y });
      }
      const numEdges = parseInt(tokens[idx++], 10);
      const edges = [];
      for (let i = 0; i < numEdges; i++) {
        const u = parseInt(tokens[idx++], 10);
        const v = parseInt(tokens[idx++], 10);
        edges.push([u, v]);
      }

      const cornerPts = pts.slice(0, Math.max(3, Math.min(numCorners || 4, pts.length)));
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of cornerPts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
      const spanX = Math.max(maxX - minX, 1e-9);
      const spanY = Math.max(maxY - minY, 1e-9);
      const norm = (p) => ({
        x: (p.x - minX) / spanX,
        y: (p.y - minY) / spanY,
      });

      const decls = [];
      for (let i = 0; i < edges.length; i++) {
        const [u, v] = edges[i];
        if (!pts[u] || !pts[v]) continue;
        const p1 = norm(pts[u]);
        const p2 = norm(pts[v]);
        decls.push({
          type: "crease",
          line: `tf_e${i}`,
          seg: { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y },
          label: `${filename}: e${i} (${u}–${v})`,
          isGrid: false,
        });
      }

      pushUndo();
      state.picks = [];
      state.selectedGridLine = null;
      state.selectedSegmentId = null;
      state.declarations = decls;
      state.guideOnlyLines = new Set();
      state.points = { ...CORNERS };
      state.lines = {};
      state.lastOri = "";
      state.solveResult = null;
      state.mvAssignments = null;
      render();
      showToast(
        `Loaded test_files/${filename} (${pts.length} pts, ${decls.length} edges) — click Solve M/V`,
        "success",
        3500
      );
    } catch (err) {
      showToast(`Failed to load ${filename}: ${err.message}`, "error", 4500);
    } finally {
      state.busy = false;
      updateUndoButtons();
    }
  }

  // ============================================================================
  // Picking Logic
  // ============================================================================

  function expectedOperandKind() {
    const toolDef = TOOLS[state.tool];
    if (!toolDef || !toolDef.slots.length) return null;
    const slot = toolDef.slots[state.picks.length];
    return slot ? slot.kind : null;
  }

  function handlePickOperand(pick) {
    if (state.busy) return;
    const expected = expectedOperandKind();
    if (!expected) return;

    const matches =
      pick.kind === expected ||
      (expected === "segment" && pick.kind === "line") ||
      (expected === "line" && pick.kind === "segment");

    if (!matches) {
      showToast(`Expected a ${expected} for step ${state.picks.length + 1}`, "error", 2200);
      return;
    }

    // Prevent obvious duplicate-operand clicks (same line twice in intersect/O3/O7, same point twice in O1/O2/O5)
    if (state.picks.length >= 1) {
      const prev = state.picks[state.picks.length - 1];
      const curKey = pick.rootLine || pick.name;
      const prevKey = prev.rootLine || prev.name;
      if (
        (state.tool === "intersect" || state.tool === "fold3") &&
        curKey === prevKey
      ) {
        showToast("Pick a different line for step 2.", "error", 2200);
        return;
      }
      if (
        (state.tool === "fold1" || state.tool === "fold2") &&
        curKey === prevKey
      ) {
        showToast("Pick a different point for step 2.", "error", 2200);
        return;
      }
      if (state.tool === "fold5" && state.picks.length === 1 && curKey === prevKey) {
        showToast("Pivot point Q must be different from point P.", "error", 2200);
        return;
      }
      if (state.tool === "fold7" && state.picks.length === 2 && curKey === prevKey) {
        showToast("Target line must be different from perpendicular line.", "error", 2200);
        return;
      }
    }

    state.picks.push(pick);
    render();

    const toolDef = TOOLS[state.tool];
    if (state.picks.length === toolDef.slots.length && state.autoApply) {
      applyCurrentTool();
    }
  }

  function setTool(toolKey) {
    if (!TOOLS[toolKey]) return;
    state.tool = toolKey;
    state.picks = [];
    if (toolKey !== "select") {
      state.selectedGridLine = null;
      state.selectedSegmentId = null;
    }
    const def = TOOLS[toolKey];
    state.solutionIndex = def.solutions ? def.solutions[0] : 1;
    render();
  }

  // ============================================================================
  // Toast Notifications
  // ============================================================================

  let toastTimer = null;
  function showToast(msg, variant = "info", durationMs = 3000) {
    clearTimeout(toastTimer);
    els.toast.textContent = msg;
    els.toast.className = `toast toast-${variant}`;
    if (durationMs > 0) {
      toastTimer = setTimeout(() => {
        els.toast.classList.add("hidden");
      }, durationMs);
    }
  }

  // ============================================================================
  // SVG Rendering
  // ============================================================================

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    return el;
  }

  function clearGroup(g) {
    while (g.firstChild) g.removeChild(g.firstChild);
  }

  function renderSvg() {
    clearGroup(els.layerPaper);
    clearGroup(els.layerGrid);
    clearGroup(els.layerCreases);
    clearGroup(els.layerFolds);
    clearGroup(els.layerMv);
    clearGroup(els.layerSelection);
    clearGroup(els.layerPoints);
    clearGroup(els.layerLabels);

    const expected = expectedOperandKind();
    const activeSegs = computeActiveSegments();
    els.svg.classList.toggle("svg-mode-remove", state.tool === "remove");

    // 1. Paper square + clickable border hit targets (for picking paper edges as lines)
    const paperRect = svgEl("rect", {
      x: PAD,
      y: PAD,
      width: PAPER_SIZE,
      height: PAPER_SIZE,
      class: "paper-rect",
    });
    paperRect.addEventListener("click", (evt) => {
      if (state.tool === "select") {
        state.selectedGridLine = null;
        state.selectedSegmentId = null;
        render();
        return;
      }
      if (expected !== "point") return;
      const pt = fromSvgPoint(evt);
      const cx = Math.min(1, Math.max(0, pt.x));
      const cy = Math.min(1, Math.max(0, pt.y));
      if (state.showGrid && state.gridType === "triangle") {
        const N = state.gridN;
        const s = 1 / N;
        const h = (s * Math.sqrt(3)) / 2;
        const maxRows = Math.floor(1 / h);
        const j = Math.max(0, Math.min(maxRows, Math.round(cy / h)));
        const offset = j % 2 === 1 ? 0.5 * s : 0;
        const iMax = j % 2 === 1 ? N - 1 : N;
        const i = Math.max(0, Math.min(iMax, Math.round((cx - offset) / s)));
        const sx = Math.max(0, Math.min(1, i * s + offset));
        const sy = Math.max(0, Math.min(1, j * h));
        if (state.bypassZ3) {
          pickDirectPoint(sx, sy, `tri_${i}_${j}`);
        } else {
          const [a, b] = reduceFrac(Math.round(sx * 10000), 10000);
          const [c, d] = reduceFrac(Math.round(sy * 10000), 10000);
          pickRationalPoint(a, b, c, d);
        }
        return;
      }
      let a, b, c, d;
      if (state.showGrid) {
        [a, b] = reduceFrac(Math.round(cx * state.gridN), state.gridN);
        [c, d] = reduceFrac(Math.round(cy * state.gridM), state.gridM);
      } else {
        [a, b] = reduceFrac(Math.round(cx * 1000), 1000);
        [c, d] = reduceFrac(Math.round(cy * 1000), 1000);
      }
      if (state.bypassZ3) {
        pickDirectPoint(a / b, c / d, `g_${a}_${b}_${c}_${d}`);
      } else {
        pickRationalPoint(a, b, c, d);
      }
    });
    els.layerPaper.appendChild(paperRect);

    for (const border of PAPER_BORDERS) {
      const hit = svgEl("line", {
        x1: toSvgX(border.x1),
        y1: toSvgY(border.y1),
        x2: toSvgX(border.x2),
        y2: toSvgY(border.y2),
        class: "border-hit",
      });
      hit.appendChild(svgEl("title")).textContent = `Paper border ${border.name}`;
      hit.addEventListener("click", (evt) => {
        evt.stopPropagation();
        if (expected === "line") {
          const existing = state.declarations.find(
            (d) => d.type === "line" && d.name === border.name
          );
          if (existing) {
            handlePickOperand({ kind: "line", name: border.name });
          } else {
            handlePickOperand({ kind: "line", name: border.name, borderSpec: border });
          }
        }
      });
      els.layerPaper.appendChild(hit);
    }

    // 2. Grid guide lines (guides by default)
    if (state.showGrid) {
      const drawGridLine = (orientation, k, total) => {
        const id = gridLineId(orientation, k, total);
        const seg = gridLineSegment(orientation, k, total);
        const g = svgEl("g", { class: "grid-line-group" });
        const hit = svgEl("line", {
          x1: toSvgX(seg.x1),
          y1: toSvgY(seg.y1),
          x2: toSvgX(seg.x2),
          y2: toSvgY(seg.y2),
          class: "grid-line-hit",
        });
        const vis = svgEl("line", {
          x1: toSvgX(seg.x1),
          y1: toSvgY(seg.y1),
          x2: toSvgX(seg.x2),
          y2: toSvgY(seg.y2),
          class: "grid-line-visual",
        });
        const [rk, rt] = reduceFrac(k, total);
        hit.appendChild(svgEl("title")).textContent =
          orientation === "v"
            ? `Grid x = ${rk}/${rt} (click to select)`
            : `Grid y = ${rk}/${rt} (click to select)`;

        hit.addEventListener("click", (evt) => {
          evt.stopPropagation();
          if (state.tool === "select") {
            state.selectedSegmentId = null;
            state.selectedGridLine = { id, orientation, k: rk, total: rt };
            render();
          } else if (expected === "line") {
            const lineName = `L_${id}`;
            const p1 =
              orientation === "v"
                ? { name: `g_${rk}_${rt}_0_1`, a: rk, b: rt, c: 0, d: 1 }
                : { name: `g_0_1_${rk}_${rt}`, a: 0, b: 1, c: rk, d: rt };
            const p2 =
              orientation === "v"
                ? { name: `g_${rk}_${rt}_1_1`, a: rk, b: rt, c: 1, d: 1 }
                : { name: `g_1_1_${rk}_${rt}`, a: 1, b: 1, c: rk, d: rt };
            handlePickOperand({
              kind: "line",
              name: lineName,
              gridLineSpec: { gridId: id, name: lineName, p1, p2, seg },
            });
          }
        });

        g.appendChild(hit);
        g.appendChild(vis);
        els.layerGrid.appendChild(g);
      };

      const clipLineToUnitSquare = (x0, y0, dx, dy) => {
        let tMin = -Infinity;
        let tMax = Infinity;
        const tests = [
          [-dx, x0],
          [dx, 1 - x0],
          [-dy, y0],
          [dy, 1 - y0],
        ];
        for (const [p, q] of tests) {
          if (Math.abs(p) <= 1e-12) {
            if (q < -1e-12) return null;
          } else {
            const t = q / p;
            if (p < 0) {
              if (t > tMin) tMin = t;
            } else {
              if (t < tMax) tMax = t;
            }
          }
        }
        if (tMin > tMax) return null;
        const x1 = x0 + tMin * dx;
        const y1 = y0 + tMin * dy;
        const x2 = x0 + tMax * dx;
        const y2 = y0 + tMax * dy;
        if (Math.hypot(x2 - x1, y2 - y1) <= 1e-5) return null;
        // Skip segments lying strictly on the paper border
        const onBorder =
          (Math.abs(x1) <= 1e-6 && Math.abs(x2) <= 1e-6) ||
          (Math.abs(x1 - 1) <= 1e-6 && Math.abs(x2 - 1) <= 1e-6) ||
          (Math.abs(y1) <= 1e-6 && Math.abs(y2) <= 1e-6) ||
          (Math.abs(y1 - 1) <= 1e-6 && Math.abs(y2 - 1) <= 1e-6);
        if (onBorder) return null;
        return { x1, y1, x2, y2 };
      };

      const drawTriGridLine = (id, seg, label) => {
        const g = svgEl("g", { class: "grid-line-group" });
        const hit = svgEl("line", {
          x1: toSvgX(seg.x1),
          y1: toSvgY(seg.y1),
          x2: toSvgX(seg.x2),
          y2: toSvgY(seg.y2),
          class: "grid-line-hit",
        });
        const vis = svgEl("line", {
          x1: toSvgX(seg.x1),
          y1: toSvgY(seg.y1),
          x2: toSvgX(seg.x2),
          y2: toSvgY(seg.y2),
          class: "grid-line-visual",
        });
        hit.appendChild(svgEl("title")).textContent = `${label} (click to select)`;
        hit.addEventListener("click", (evt) => {
          evt.stopPropagation();
          if (state.tool === "select") {
            state.selectedSegmentId = null;
            state.selectedGridLine = { id, seg, label };
            render();
          }
        });
        g.appendChild(hit);
        g.appendChild(vis);
        els.layerGrid.appendChild(g);
      };

      if (state.gridType === "triangle") {
        const N = state.gridN;
        const s = 1 / N;
        const sqrt3 = Math.sqrt(3);
        const h = (s * sqrt3) / 2;

        // 1. Horizontal rows y = j * h
        const maxRows = Math.floor(1 / h);
        for (let j = 1; j <= maxRows; j++) {
          const y = j * h;
          if (y >= 1 - 1e-6) continue;
          drawTriGridLine(
            `tri_h_${j}_${N}`,
            { x1: 0, y1: y, x2: 1, y2: y },
            `Tri H #${j} (y=${y.toFixed(3)})`
          );
        }

        // 2. +60° diagonals: through (i * s, 0) with direction (1, sqrt(3))
        const iMinP = Math.ceil(-N / sqrt3);
        for (let i = iMinP; i < N; i++) {
          const seg = clipLineToUnitSquare(i * s, 0, 1, sqrt3);
          if (seg) {
            drawTriGridLine(`tri_p_${i}_${N}`, seg, `Tri +60° #${i}`);
          }
        }

        // 3. -60° diagonals: through (i * s, 0) with direction (-1, sqrt(3))
        const iMaxM = Math.floor(N * (1 + 1 / sqrt3));
        for (let i = 1; i <= iMaxM; i++) {
          const seg = clipLineToUnitSquare(i * s, 0, -1, sqrt3);
          if (seg) {
            drawTriGridLine(`tri_m_${i}_${N}`, seg, `Tri −60° #${i}`);
          }
        }
      } else {
        for (let i = 1; i < state.gridN; i++) drawGridLine("v", i, state.gridN);
        for (let j = 1; j < state.gridM; j++) drawGridLine("h", j, state.gridM);
      }
    }

    // 3. Active independent segments (both axiom folds/split pieces AND grid creases/split pieces)
    for (const seg of activeSegs) {
      const isGuide = state.guideOnlyLines.has(seg.id);
      const grp = svgEl("g", { class: "fold-line-group" });
      const hit = svgEl("line", {
        x1: toSvgX(seg.x1),
        y1: toSvgY(seg.y1),
        x2: toSvgX(seg.x2),
        y2: toSvgY(seg.y2),
        class: "fold-line-hit",
      });

      let visualClass = "fold-line-visual";
      if (isGuide) visualClass = "fold-line-guide";
      else if (seg.isGrid) visualClass = "grid-crease-line";

      const vis = svgEl("line", {
        x1: toSvgX(seg.x1),
        y1: toSvgY(seg.y1),
        x2: toSvgX(seg.x2),
        y2: toSvgY(seg.y2),
        class: visualClass,
      });
      hit.appendChild(svgEl("title")).textContent = seg.label;

      hit.addEventListener("click", (evt) => {
        evt.stopPropagation();
        if (state.tool === "remove") {
          removeSegment(seg.id);
        } else if (expected === "segment") {
          handlePickOperand({ kind: "segment", name: seg.id, seg });
        } else if (expected === "line") {
          handlePickOperand({ kind: "line", name: seg.id, rootLine: seg.rootLine, seg });
        } else if (state.tool === "select") {
          state.selectedGridLine = null;
          state.selectedSegmentId = seg.id;
          render();
        }
      });

      grp.appendChild(hit);
      grp.appendChild(vis);
      if (seg.isGrid) {
        els.layerCreases.appendChild(grp);
      } else {
        els.layerFolds.appendChild(grp);
      }

      if (state.showLabels && !seg.isBoundary) {
        const mx = (seg.x1 + seg.x2) / 2;
        const my = (seg.y1 + seg.y2) / 2;
        const lbl = svgEl("text", {
          x: toSvgX(mx) + 5,
          y: toSvgY(my) - 5,
          class: "svg-label svg-label-line",
        });
        lbl.textContent = seg.id;
        els.layerLabels.appendChild(lbl);
      }
    }

    // 4. Future M/V overlay layer (inactive until /api/solve returns assignments)
    renderMVOverlay();

    // 5. Selection highlights (selected segment, selected grid line, picked operands)
    if (state.selectedSegmentId && state.tool === "select") {
      const seg = activeSegs.find((s) => s.id === state.selectedSegmentId);
      if (seg) {
        els.layerSelection.appendChild(
          svgEl("line", {
            x1: toSvgX(seg.x1),
            y1: toSvgY(seg.y1),
            x2: toSvgX(seg.x2),
            y2: toSvgY(seg.y2),
            class: "selected-line-glow",
          })
        );
      }
    }

    if (state.selectedGridLine && state.tool === "select") {
      const seg = state.selectedGridLine.seg
        ? state.selectedGridLine.seg
        : gridLineSegment(
            state.selectedGridLine.orientation,
            state.selectedGridLine.k,
            state.selectedGridLine.total
          );
      els.layerSelection.appendChild(
        svgEl("line", {
          x1: toSvgX(seg.x1),
          y1: toSvgY(seg.y1),
          x2: toSvgX(seg.x2),
          y2: toSvgY(seg.y2),
          class: "selected-line-glow",
        })
      );
    }

    state.picks.forEach((pick, idx) => {
      if (pick.kind === "line" || pick.kind === "segment") {
        let seg = null;
        if (pick.seg) {
          seg = pick.seg;
        } else if (pick.borderSpec) {
          seg = pick.borderSpec;
        } else if (pick.gridLineSpec) {
          seg = pick.gridLineSpec.seg;
        } else if (state.lines[pick.name]) {
          const l = state.lines[pick.name];
          seg = clipInfiniteLineToUnitSquare(l.x1, l.y1, l.x2, l.y2);
        }
        if (seg) {
          els.layerSelection.appendChild(
            svgEl("line", {
              x1: toSvgX(seg.x1),
              y1: toSvgY(seg.y1),
              x2: toSvgX(seg.x2),
              y2: toSvgY(seg.y2),
              class: "selected-line-glow",
            })
          );
        }
      } else if (pick.kind === "point") {
        const coords = resolvePointPickCoords(pick);
        if (coords) {
          els.layerSelection.appendChild(
            svgEl("circle", {
              cx: toSvgX(coords.x),
              cy: toSvgY(coords.y),
              r: 10,
              class: "point-selected-ring",
            })
          );
          const badge = svgEl("text", {
            x: toSvgX(coords.x) + 10,
            y: toSvgY(coords.y) - 9,
            class: "svg-label",
          });
          badge.textContent = `#${idx + 1}`;
          els.layerSelection.appendChild(badge);
        }
      }
    });

    // 6. Selectable grid intersection points (square AND triangular grids)
    const addSnapDot = (x, y, title, onClick, isAccent = false) => {
      const dot = svgEl("circle", {
        cx: toSvgX(x),
        cy: toSvgY(y),
        r: expected === "point" ? (isAccent ? 4.6 : 4.2) : 2.6,
        class: "point-grid-dot",
      });
      dot.appendChild(svgEl("title")).textContent = title;
      dot.addEventListener("click", (evt) => {
        evt.stopPropagation();
        if (expected === "point") {
          onClick();
        }
      });
      els.layerPoints.appendChild(dot);
    };

    if (state.showGrid && state.gridType === "square") {
      for (let i = 0; i <= state.gridN; i++) {
        for (let j = 0; j <= state.gridM; j++) {
          if ((i === 0 || i === state.gridN) && (j === 0 || j === state.gridM)) continue;
          const x = i / state.gridN;
          const y = j / state.gridM;
          const [a, b] = reduceFrac(i, state.gridN);
          const [c, d] = reduceFrac(j, state.gridM);
          addSnapDot(x, y, `Grid (${a}/${b}, ${c}/${d})`, () => {
            if (state.bypassZ3) {
              pickDirectPoint(x, y, `g_${a}_${b}_${c}_${d}`);
            } else {
              pickRationalPoint(a, b, c, d);
            }
          });
        }
      }
    } else if (state.showGrid && state.gridType === "triangle") {
      const N = state.gridN;
      const s = 1 / N;
      const sqrt3 = Math.sqrt(3);
      const h = (s * sqrt3) / 2;
      const seenTriPts = [];
      const addTriSnapPoint = (x, y, tag) => {
        if (x < -1e-6 || x > 1 + 1e-6 || y < -1e-6 || y > 1 + 1e-6) return;
        const cx = Math.max(0, Math.min(1, x));
        const cy = Math.max(0, Math.min(1, y));
        // Skip the 4 paper corners (already rendered as corner dots)
        if ((cx <= 1e-6 || cx >= 1 - 1e-6) && (cy <= 1e-6 || cy >= 1 - 1e-6)) return;
        for (const prev of seenTriPts) {
          if (Math.hypot(prev.x - cx, prev.y - cy) <= 1e-5) return;
        }
        seenTriPts.push({ x: cx, y: cy });
        addSnapDot(cx, cy, `Tri (${cx.toFixed(3)}, ${cy.toFixed(3)})`, () => {
          if (state.bypassZ3) {
            pickDirectPoint(cx, cy, tag);
          } else {
            const [a, b] = reduceFrac(Math.round(cx * 10000), 10000);
            const [c, d] = reduceFrac(Math.round(cy * 10000), 10000);
            pickRationalPoint(a, b, c, d);
          }
        });
      };

      // All equilateral lattice vertices
      const maxRows = Math.floor(1 / h);
      for (let j = 0; j <= maxRows; j++) {
        const y = j * h;
        const offset = j % 2 === 1 ? 0.5 * s : 0;
        const iMax = j % 2 === 1 ? N - 1 : N;
        for (let i = 0; i <= iMax; i++) {
          addTriSnapPoint(i * s + offset, y, `tri_${i}_${j}`);
        }
      }
      // Also snap to border endpoints of +60° and -60° lines (e.g. top edge y=1)
      const iMinP = Math.ceil(-N / sqrt3);
      for (let i = iMinP; i < N; i++) {
        const seg = clipRayToUnitSquare(i * s, 0, 1, sqrt3);
        if (seg) {
          addTriSnapPoint(seg.x1, seg.y1, `trip_${i}_a`);
          addTriSnapPoint(seg.x2, seg.y2, `trip_${i}_b`);
        }
      }
      const iMaxM = Math.floor(N * (1 + 1 / sqrt3));
      for (let i = 1; i <= iMaxM; i++) {
        const seg = clipRayToUnitSquare(i * s, 0, -1, sqrt3);
        if (seg) {
          addTriSnapPoint(seg.x1, seg.y1, `trim_${i}_a`);
          addTriSnapPoint(seg.x2, seg.y2, `trim_${i}_b`);
        }
      }
    }

    // In Bypass Z3 mode, also expose clickable snap dots on active segment endpoints
    if (state.bypassZ3 && expected === "point") {
      const epSeen = [];
      for (const seg of activeSegs) {
        if (seg.isBoundary) continue;
        for (const [ex, ey, suffix] of [
          [seg.x1, seg.y1, "a"],
          [seg.x2, seg.y2, "b"],
        ]) {
          if ((ex <= 1e-6 || ex >= 1 - 1e-6) && (ey <= 1e-6 || ey >= 1 - 1e-6)) continue;
          if (epSeen.some((p) => Math.hypot(p.x - ex, p.y - ey) <= 1e-5)) continue;
          epSeen.push({ x: ex, y: ey });
          addSnapDot(
            ex,
            ey,
            `Endpoint (${ex.toFixed(3)}, ${ey.toFixed(3)})`,
            () => pickDirectPoint(ex, ey, `ep_${seg.id}_${suffix}`),
            true
          );
        }
      }
    }

    // 7. Named points (4 corners + DEFINE points + symbolic intersect points)
    for (const [name, pt] of Object.entries(state.points)) {
      const isCorner = Boolean(CORNERS[name]);
      const circle = svgEl("circle", {
        cx: toSvgX(pt.x),
        cy: toSvgY(pt.y),
        r: isCorner ? 5.5 : 5,
        class: isCorner ? "point-corner" : "point-named",
      });
      circle.appendChild(svgEl("title")).textContent = `${name} (${pt.x.toFixed(4)}, ${pt.y.toFixed(4)})`;
      circle.addEventListener("click", (evt) => {
        evt.stopPropagation();
        if (expected === "point") {
          handlePickOperand({ kind: "point", name });
        }
      });
      els.layerPoints.appendChild(circle);

      if (state.showLabels) {
        let dx = 8;
        let dy = -8;
        if (name === "LB") { dx = -22; dy = 16; }
        else if (name === "RB") { dx = 8; dy = 16; }
        else if (name === "LT") { dx = -22; dy = -8; }
        else if (name === "RT") { dx = 8; dy = -8; }
        const lbl = svgEl("text", {
          x: toSvgX(pt.x) + dx,
          y: toSvgY(pt.y) + dy,
          class: "svg-label",
        });
        lbl.textContent = name;
        els.layerLabels.appendChild(lbl);
      }
    }
  }

  function renderMVOverlay() {
    if (!state.mvAssignments || !state.mvAssignments.length) return;

    // 1. Highlight conflicting layer-cycle creases underneath the M/V strokes
    for (const seg of state.mvAssignments) {
      if (!seg.conflict) continue;
      els.layerMv.appendChild(
        svgEl("line", {
          x1: toSvgX(seg.x1),
          y1: toSvgY(seg.y1),
          x2: toSvgX(seg.x2),
          y2: toSvgY(seg.y2),
          class: "mv-edge-conflict",
        })
      );
    }

    // 2. Render M / V / U / 0 crease assignments
    for (const seg of state.mvAssignments) {
      const cls =
        seg.type === "M" ? "mv-edge-M" :
        seg.type === "V" ? "mv-edge-V" :
        seg.type === "U" ? "mv-edge-U" : "mv-edge-0";
      els.layerMv.appendChild(
        svgEl("line", {
          x1: toSvgX(seg.x1),
          y1: toSvgY(seg.y1),
          x2: toSvgX(seg.x2),
          y2: toSvgY(seg.y2),
          class: cls,
        })
      );
    }

    // 3. Optional face layer indices (L0, L1, ...) from global flat-foldability test
    const faces = state.solveResult && Array.isArray(state.solveResult.faces)
      ? state.solveResult.faces
      : [];
    if (state.showFaceLayers && faces.length > 0) {
      for (const face of faces) {
        const poly = face.original;
        if (!Array.isArray(poly) || poly.length < 3 || face.layer < 0) continue;
        let cx = 0;
        let cy = 0;
        for (const [px, py] of poly) {
          cx += px;
          cy += py;
        }
        cx /= poly.length;
        cy /= poly.length;
        const lbl = svgEl("text", {
          x: toSvgX(cx),
          y: toSvgY(cy),
          class: "svg-layer-badge",
        });
        lbl.textContent = `L${face.layer}`;
        els.layerMv.appendChild(lbl);
      }
    }
  }

  function pickDirectPoint(x, y, label) {
    for (const [name, pt] of Object.entries(state.points)) {
      if (Math.hypot(pt.x - x, pt.y - y) < 1e-6) {
        handlePickOperand({ kind: "point", name, coords: { x: pt.x, y: pt.y } });
        return;
      }
    }
    handlePickOperand({
      kind: "point",
      name: label || `pt_${x.toFixed(3)}_${y.toFixed(3)}`,
      coords: { x, y },
    });
  }

  function pickRationalPoint(a, b, c, d) {
    const x = a / b;
    const y = c / d;
    for (const [name, pt] of Object.entries(state.points)) {
      if (Math.hypot(pt.x - x, pt.y - y) < 1e-9) {
        handlePickOperand({ kind: "point", name });
        return;
      }
    }
    const name = `g_${a}_${b}_${c}_${d}`;
    handlePickOperand({
      kind: "point",
      name,
      gridSpec: { name, a, b, c, d },
    });
  }

  function toggleLineGuideStatus(segId) {
    pushUndo();
    if (state.guideOnlyLines.has(segId)) {
      state.guideOnlyLines.delete(segId);
      showToast(`${segId} marked as exported crease`, "success", 1800);
    } else {
      state.guideOnlyLines.add(segId);
      showToast(`${segId} set to construction guide (excluded from .in)`, "info", 1800);
    }
    render();
  }

  function startSplitForSegment(segId) {
    const seg = findActiveSegment(segId);
    if (!seg) return;
    state.tool = "split";
    state.selectedGridLine = null;
    state.selectedSegmentId = null;
    state.picks = [{ kind: "segment", name: seg.id, seg }];
    render();
    showToast(`Pick a point on '${seg.id}' to split it`, "info", 2800);
  }

  // ============================================================================
  // Panel Rendering
  // ============================================================================

  function renderPanels() {
    const BYPASS_TOOLS = new Set(["select", "remove", "fold1", "fold2"]);
    if (els.chkBypassZ3) els.chkBypassZ3.checked = state.bypassZ3;
    if (els.bypassZ3Bar) els.bypassZ3Bar.classList.toggle("active", state.bypassZ3);
    if (els.toolsModeTag) {
      els.toolsModeTag.textContent = state.bypassZ3 ? "Bypass Z3 · O1/O2" : "O1–O7";
    }
    for (const btn of els.toolBtns) {
      const toolKey = btn.dataset.tool;
      const hiddenInBypass = state.bypassZ3 && !BYPASS_TOOLS.has(toolKey);
      btn.classList.toggle("hidden", hiddenInBypass);
      btn.classList.toggle("active", toolKey === state.tool);
    }

    const toolDef = TOOLS[state.tool];
    if (state.bypassZ3 && state.tool === "fold1") {
      els.axiomTitle.textContent = "O1 (Bypass Z3) — Segment P1 → P2";
      els.axiomDesc.textContent =
        "Draws only the finite segment from P1 to P2 (does NOT extend past endpoints). Bypasses Z3 SAT validation.";
    } else if (state.bypassZ3 && state.tool === "fold2") {
      els.axiomTitle.textContent = "O2 (Bypass Z3) — Point onto Point";
      els.axiomDesc.textContent =
        "Perpendicular bisector folding P1 onto P2 (clipped to paper). Bypasses Z3 SAT validation.";
    } else {
      els.axiomTitle.textContent = toolDef.title;
      els.axiomDesc.textContent = toolDef.desc;
    }
    if (toolDef.refImage) {
      els.axiomRefImg.src = toolDef.refImage;
      els.axiomRefImg.alt = toolDef.title;
      els.axiomRefWrap.classList.remove("hidden");
    } else {
      els.axiomRefWrap.classList.add("hidden");
    }
    els.btnCreateFold.textContent = state.tool === "split" ? "Split Line" : "Create Fold";

    // Solution branch selector for O5 / O6
    if (toolDef.solutions) {
      els.solutionSelector.classList.remove("hidden");
      els.solutionHelp.textContent = toolDef.solutionHelp || "";
      els.solutionButtons.innerHTML = "";
      for (const sol of toolDef.solutions) {
        const b = document.createElement("button");
        b.textContent = `Sol ${sol}`;
        b.className = sol === state.solutionIndex ? "active" : "";
        b.addEventListener("click", () => {
          state.solutionIndex = sol;
          render();
        });
        els.solutionButtons.appendChild(b);
      }
    } else {
      els.solutionSelector.classList.add("hidden");
    }

    // Operand slots
    els.operandSlots.innerHTML = "";
    toolDef.slots.forEach((slot, idx) => {
      const div = document.createElement("div");
      const picked = state.picks[idx];
      div.className = "operand-slot" + (picked ? " filled" : idx === state.picks.length ? " current" : "");
      div.innerHTML = `<span>${idx + 1}. ${slot.label}</span><span class="slot-val">${picked ? picked.name : "pick " + slot.kind}</span>`;
      els.operandSlots.appendChild(div);
    });

    els.btnCreateFold.disabled =
      state.busy || toolDef.slots.length === 0 || state.picks.length !== toolDef.slots.length;
    els.btnResetPick.disabled = state.picks.length === 0;

    // Prompt banner
    if (state.tool === "remove") {
      els.promptText.textContent =
        "Remove Line mode: click any fold, split piece, or grid crease on the canvas to erase it immediately (press Esc to exit).";
    } else if (toolDef.slots.length === 0) {
      els.promptText.textContent =
        "Select mode: click any segment to toggle crease/guide, split, or remove it — or click a grid line to mark it as a crease.";
    } else if (state.picks.length < toolDef.slots.length) {
      const nextSlot = toolDef.slots[state.picks.length];
      const solStr = toolDef.solutions ? ` (Sol ${state.solutionIndex})` : "";
      els.promptText.textContent = `${toolDef.title}${solStr} — Step ${state.picks.length + 1}/${toolDef.slots.length}: click a ${nextSlot.kind} for "${nextSlot.label}".`;
    } else {
      els.promptText.textContent = `All operands selected — click '${els.btnCreateFold.textContent}' (or press Enter) to validate.`;
    }

    // Selected segment action box
    const activeSegs = computeActiveSegments();
    const selSeg =
      state.tool === "select" && state.selectedSegmentId
        ? activeSegs.find((s) => s.id === state.selectedSegmentId)
        : null;
    if (selSeg) {
      const isGuide = state.guideOnlyLines.has(selSeg.id);
      els.selectedSegLabel.textContent = selSeg.id;
      els.btnSegToggleCrease.textContent = isGuide ? "Mark Crease" : "Set Guide";
      els.segmentSelectionBox.classList.remove("hidden");
    } else {
      els.segmentSelectionBox.classList.add("hidden");
    }

    // Grid controls state
    const isTriGrid = state.gridType === "triangle";
    els.selectGridType.value = state.gridType;
    els.labelGridN.textContent = isTriGrid ? "Divisions (N)" : "Columns (N)";
    els.rowGridM.classList.toggle("hidden", isTriGrid);

    // Selected grid line box
    if (state.selectedGridLine && state.tool === "select") {
      const g = state.selectedGridLine;
      if (g.label) {
        els.selectedGridLabel.textContent = g.label;
      } else {
        const axis = g.orientation === "v" ? "x" : "y";
        els.selectedGridLabel.textContent = `${axis} = ${g.k}/${g.total}`;
      }
      const creased = isGridLineCreased(g.id);
      els.btnToggleGridCrease.textContent = creased ? "Unmark Grid Crease" : "Mark as Crease";
      els.gridSelectionBox.classList.remove("hidden");
    } else {
      els.gridSelectionBox.classList.add("hidden");
    }

    // Right panel tab state
    for (const btn of els.rightTabBtns) {
      btn.classList.toggle("active", btn.dataset.rightTab === state.rightTab);
    }
    els.panelSegments.classList.toggle("hidden", state.rightTab !== "segments");
    els.panelHistory.classList.toggle("hidden", state.rightTab !== "history");

    // Active Segments list
    const displaySegs = activeSegs.filter((s) => !s.isBoundary);
    els.segmentsCount.textContent = String(displaySegs.length);
    els.segmentsList.innerHTML = "";
    if (displaySegs.length === 0) {
      const li = document.createElement("li");
      li.className = "history-empty";
      li.textContent = "No active interior segments yet. Construct a fold (O1–O7) or mark a grid crease.";
      els.segmentsList.appendChild(li);
    } else {
      for (const seg of displaySegs) {
        const li = document.createElement("li");
        li.className = "history-item";

        const main = document.createElement("div");
        main.className = "history-main";

        const title = document.createElement("div");
        title.className = "history-title";
        const badgeCls = seg.isSplitChild ? "badge-split" : seg.isGrid ? "badge-crease" : "badge-fold";
        const badgeTxt = seg.isSplitChild ? "SPLIT" : seg.isGrid ? "GRID" : "FOLD";
        title.innerHTML = `<span class="badge ${badgeCls}">${badgeTxt}</span><span>${seg.id}</span>`;

        const detail = document.createElement("div");
        detail.className = "history-detail";
        detail.textContent = `(${seg.x1.toFixed(3)},${seg.y1.toFixed(3)}) → (${seg.x2.toFixed(3)},${seg.y2.toFixed(3)})`;

        const actions = document.createElement("div");
        actions.className = "history-actions";

        const isCrease = !state.guideOnlyLines.has(seg.id);
        const creaseBtn = document.createElement("button");
        creaseBtn.className = "icon-btn" + (isCrease ? " crease-on" : "");
        creaseBtn.textContent = isCrease ? "Crease" : "Guide";
        creaseBtn.title = "Toggle whether this segment is exported in .in";
        creaseBtn.addEventListener("click", () => toggleLineGuideStatus(seg.id));
        actions.appendChild(creaseBtn);

        const splitBtn = document.createElement("button");
        splitBtn.className = "icon-btn";
        splitBtn.textContent = "Split";
        splitBtn.title = "Split this segment at a point";
        splitBtn.addEventListener("click", () => startSplitForSegment(seg.id));
        actions.appendChild(splitBtn);

        const rmBtn = document.createElement("button");
        rmBtn.className = "icon-btn delete-btn";
        rmBtn.textContent = "✕";
        rmBtn.title = "Remove only this segment";
        rmBtn.addEventListener("click", () => removeSegment(seg.id));
        actions.appendChild(rmBtn);

        main.appendChild(title);
        main.appendChild(detail);
        li.appendChild(main);
        li.appendChild(actions);
        els.segmentsList.appendChild(li);
      }
    }

    // Construction History list
    els.historyCount.textContent = String(state.declarations.length);
    els.historyList.innerHTML = "";
    if (state.declarations.length === 0) {
      const li = document.createElement("li");
      li.className = "history-empty";
      li.textContent = "No folds yet. Pick an axiom (O1–O7) or load a sample pattern.";
      els.historyList.appendChild(li);
    } else {
      state.declarations.forEach((decl, idx) => {
        const li = document.createElement("li");
        li.className = "history-item";

        const main = document.createElement("div");
        main.className = "history-main";

        const title = document.createElement("div");
        title.className = "history-title";

        const detail = document.createElement("div");
        detail.className = "history-detail";

        const actions = document.createElement("div");
        actions.className = "history-actions";

        if (decl.type === "line") {
          title.innerHTML = `<span class="badge badge-fold">${decl.fold}</span><span>${decl.name}</span>`;
          detail.textContent = `${decl.name} = ${decl.fold} ${decl.args.join(" ")}`;
        } else if (decl.type === "point" && decl.kind === "grid") {
          title.innerHTML = `<span class="badge badge-point">DEF</span><span>${decl.name}</span>`;
          detail.textContent = `(${decl.a}/${decl.b}, ${decl.c}/${decl.d})`;
        } else if (decl.type === "point" && decl.kind === "intersect") {
          title.innerHTML = `<span class="badge badge-point">INT</span><span>${decl.name}</span>`;
          detail.textContent = `${decl.l1} ∩ ${decl.l2}`;
        } else if (decl.type === "crease") {
          const g = parseGridLineId(decl.line);
          const label = g ? `${g.orientation === "v" ? "x" : "y"}=${g.k}/${g.total}` : decl.line;
          title.innerHTML = `<span class="badge badge-crease">GRID</span><span>${label}</span>`;
          detail.textContent = `crease ${decl.line}`;
        } else if (decl.type === "split") {
          title.innerHTML = `<span class="badge badge-split">SPLIT</span><span>${decl.target} @ ${decl.point}</span>`;
          detail.textContent = `→ ${decl.left}, ${decl.right}`;
        } else if (decl.type === "remove_segment") {
          title.innerHTML = `<span class="badge badge-remove">DEL</span><span>${decl.segment}</span>`;
          detail.textContent = `removed segment ${decl.segment}`;
        }

        const delBtn = document.createElement("button");
        delBtn.className = "icon-btn delete-btn";
        delBtn.textContent = "✕";
        delBtn.title = "Delete declaration (and any dependents)";
        delBtn.addEventListener("click", () => deleteDeclaration(idx));
        actions.appendChild(delBtn);

        main.appendChild(title);
        main.appendChild(detail);
        li.appendChild(main);
        li.appendChild(actions);
        els.historyList.appendChild(li);
      });
    }

    // Solver panel status & buttons
    els.rowSolveEngine.classList.toggle("hidden", state.solveMode !== "global");
    els.selectSolveEngine.value = state.solveEngine;
    const res = state.solveResult;
    const hasOverlay = Boolean(res || (state.mvAssignments && state.mvAssignments.length));
    els.btnClearMv.disabled = !hasOverlay;
    els.btnSolvePanel.disabled = state.busy;
    els.btnSolve.disabled = state.busy;

    if (res) {
      els.solveResultCard.classList.remove("hidden", "solve-ok", "solve-warn", "solve-err");
      els.solveStatusBadge.className = "badge";
      els.solveStatusBadge.textContent = res.status || "UNKNOWN";
      if (res.status === "FOLDABLE" || res.status === "MV_SAT") {
        els.solveResultCard.classList.add("solve-ok");
        els.solveStatusBadge.classList.add("badge-ok");
      } else if (res.status === "NOT_GLOBALLY_FOLDABLE") {
        els.solveResultCard.classList.add("solve-warn");
        els.solveStatusBadge.classList.add("badge-warn");
      } else {
        els.solveResultCard.classList.add("solve-err");
        els.solveStatusBadge.classList.add("badge-err");
      }

      const metaParts = [];
      if (res.mode === "global") {
        if (res.engine === "mono") {
          metaParts.push(`mono/${res.encoding || "int"}`);
        } else {
          metaParts.push(res.learn === false ? "cegar/no-learn" : "cegar");
        }
      }
      if (typeof res.num_faces === "number" && res.num_faces > 0) metaParts.push(`${res.num_faces} faces`);
      if (res.engine !== "mono" && typeof res.iterations === "number" && res.iterations > 0) {
        metaParts.push(`iter #${res.iterations}`);
      }
      if (Array.isArray(res.cycle_creases) && res.cycle_creases.length > 0) {
        metaParts.push(`${res.cycle_creases.length} conflict(s)`);
      }
      els.solveMeta.textContent = metaParts.join(" · ");
      els.solveMessage.textContent = res.message || "";
      els.btnExportFoldJson.disabled = !(res.ok && Array.isArray(res.faces) && res.faces.length > 0);

      const has3dSource =
        res.ok &&
        ((Array.isArray(res.faces) && res.faces.length > 0) ||
          (Array.isArray(res.points) && res.points.length >= 3));
      if (has3dSource) {
        els.print3dBox.classList.remove("hidden");
        const foldedOpt = els.select3dMode.querySelector('option[value="folded"]');
        if (foldedOpt) {
          foldedOpt.disabled = res.foldable !== true;
          foldedOpt.textContent =
            res.foldable === true ? "Folded Relief" : "Folded Relief (needs FOLDABLE)";
        }
        const fold3dOpt = els.select3dMode.querySelector('option[value="fold3d"]');
        const hasFaces = Array.isArray(res.faces) && res.faces.length > 0;
        if (fold3dOpt) {
          fold3dOpt.disabled = !hasFaces;
          fold3dOpt.textContent = hasFaces
            ? "3D Fold (Real Rotation)"
            : "3D Fold (needs faces)";
        }
        if (res.foldable !== true && state.print3dMode === "folded") {
          state.print3dMode = hasFaces ? "fold3d" : "plate";
        }
        if (!hasFaces && state.print3dMode === "fold3d") {
          state.print3dMode = "plate";
        }
        els.select3dMode.value = state.print3dMode;
        els.select3dFormat.value = state.print3dFormat;
        els.input3dSize.value = String(state.print3dSize);
        if (state.print3dMode === "folded") {
          els.label3dThickness.textContent = "Layer (mm)";
          els.input3dThickness.min = "0.1";
          els.input3dThickness.max = "20";
          els.input3dThickness.step = "0.1";
          els.input3dThickness.value = String(state.print3dThickness);
          els.row3dHinges.classList.remove("hidden");
          els.row3dAngles.classList.add("hidden");
        } else if (state.print3dMode === "fold3d") {
          els.label3dThickness.textContent = "Curl (°)";
          els.input3dThickness.min = "0";
          els.input3dThickness.max = "180";
          els.input3dThickness.step = "5";
          els.input3dThickness.value = String(state.print3dCurl);
          els.input3dAngles.value = state.print3dAngles;
          els.row3dHinges.classList.add("hidden");
          els.row3dAngles.classList.remove("hidden");
        } else {
          els.label3dThickness.textContent = "Base (mm)";
          els.input3dThickness.min = "0.2";
          els.input3dThickness.max = "20";
          els.input3dThickness.step = "0.2";
          els.input3dThickness.value = String(state.print3dBaseThickness);
          els.row3dHinges.classList.add("hidden");
          els.row3dAngles.classList.add("hidden");
        }
        els.chk3dHinges.checked = state.print3dConnectHinges;
        const can3d = canRun3dExport();
        els.btnExport3d.disabled = !can3d || state.busy;
        els.btnPreview3d.disabled = !can3d || state.busy;
      } else {
        els.print3dBox.classList.add("hidden");
        els.btnExport3d.disabled = true;
        els.btnPreview3d.disabled = true;
      }
    } else {
      els.solveResultCard.classList.add("hidden");
      els.print3dBox.classList.add("hidden");
      els.btnExportFoldJson.disabled = true;
      els.btnExport3d.disabled = true;
      els.btnPreview3d.disabled = true;
    }

    // Export & footer stats
    const { graph } = generateInText();
    els.statVertices.textContent = String(graph.vertices.length);
    els.statEdges.textContent = String(graph.edges.length);
    els.statMerged.textContent = String(graph.mergedCount);

    els.canvasStats.textContent = `${displaySegs.length} segment${displaySegs.length === 1 ? "" : "s"} · ${graph.edges.length} planar edge${graph.edges.length === 1 ? "" : "s"}`;
  }

  function render() {
    renderSvg();
    renderPanels();
    updateUndoButtons();
  }

  // ============================================================================
  // Preview Modal
  // ============================================================================

  function openPreview(tab = "in") {
    state.previewTab = tab;
    updatePreviewModal();
    els.previewModal.classList.remove("hidden");
  }

  function updatePreviewModal() {
    for (const btn of els.tabBtns) {
      btn.classList.toggle("active", btn.dataset.tab === state.previewTab);
    }
    if (state.previewTab === "in") {
      els.modalCode.textContent = generateInText(state.inExportScale).text;
    } else {
      els.modalCode.textContent = generateOriText();
    }
  }

  function closePreview() {
    els.previewModal.classList.add("hidden");
  }

  // ============================================================================
  // Interactive 3D Print Preview Modal (Pure Canvas 2D Projection)
  // ============================================================================

  function open3dPreview() {
    if (!canRun3dExport()) return;
    if (state.print3dMode === "folded") {
      els.modal3dTitle.textContent = "3D Print Preview — Folded Paper (Option A)";
    } else if (state.print3dMode === "fold3d") {
      els.modal3dTitle.textContent = "3D Preview — Real 3D Rotation (fold3d)";
    } else {
      els.modal3dTitle.textContent = "3D Print Preview — Crease Plate (Option B)";
    }
    const isFolded = state.print3dMode === "folded";
    const isFold3d = state.print3dMode === "fold3d";
    els.wrap3dExplode.classList.toggle("hidden", isFold3d);
    els.wrap3dCurl.classList.toggle("hidden", !isFold3d);
    els.wrap3dPreviewBends.classList.toggle("hidden", isFold3d);
    els.range3dExplode.value = String(state.preview3dExplode);
    els.range3dExplode.disabled = !isFolded;
    els.range3dCurl.value = String(state.print3dCurl);
    els.val3dCurl.textContent = `${Math.round(state.print3dCurl)}°`;
    els.chk3dPreviewBends.checked = state.preview3dShowBends;
    els.chk3dPreviewBends.disabled = !isFolded;
    els.select3dColor.value = state.preview3dColorMode;
    els.select3dColor.disabled = !isFolded && !isFold3d;
    els.preview3dModal.classList.remove("hidden");
    render3dPreview();
  }

  function close3dPreview() {
    els.preview3dModal.classList.add("hidden");
  }

  function reset3dView() {
    state.preview3dYaw = -0.62;
    state.preview3dPitch = 0.68;
    state.preview3dZoom = 1.0;
    state.preview3dExplode = 10;
    els.range3dExplode.value = "10";
    render3dPreview();
  }

  function set3dEdgeView() {
    state.preview3dPitch = 1.38;
    state.preview3dZoom = 1.05;
    if (state.preview3dExplode < 10) {
      state.preview3dExplode = 14;
      els.range3dExplode.value = "14";
    }
    render3dPreview();
  }

  function rotate3d(p, yaw, pitch) {
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const x1 = p[0] * cy - p[1] * sy;
    const y1 = p[0] * sy + p[1] * cy;
    const z1 = p[2];

    // Right-handed X-rotation by -pitch so +Z stacks upward on screen and +pitch tilts from top-down to edge-on
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const y2 = y1 * cp + z1 * sp;
    const z2 = -y1 * sp + z1 * cp;
    return [x1, y2, z2];
  }

  function pointInPolygon2d(px, py, poly) {
    let inside = false;
    const n = poly.length;
    if (n < 3) return false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = poly[i][0];
      const yi = poly[i][1];
      const xj = poly[j][0];
      const yj = poly[j][1];
      if ((yi > py) !== (yj > py)) {
        const xInt = ((xj - xi) * (py - yi)) / (yj - yi) + xi;
        if (px < xInt) inside = !inside;
      }
    }
    return inside;
  }

  function faceSideOfSegment2d(poly, a, b) {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-9 || !poly || poly.length < 3) return 0;
    const nx = -dy / len;
    const ny = dx / len;
    const mx = 0.5 * (a[0] + b[0]);
    const my = 0.5 * (a[1] + b[1]);

    for (const frac of [1e-3, 1e-2, 5e-2, 1e-4]) {
      const step = len * frac;
      const inL = pointInPolygon2d(mx + step * nx, my + step * ny, poly);
      const inR = pointInPolygon2d(mx - step * nx, my - step * ny, poly);
      if (inL && !inR) return 1;
      if (inR && !inL) return -1;
    }

    let total = 0;
    for (const p of poly) {
      total += (p[0] - a[0]) * nx + (p[1] - a[1]) * ny;
    }
    if (total > 1e-9) return 1;
    if (total < -1e-9) return -1;
    return 0;
  }

  function pointOnSegment2d(p, a, b, tol) {
    const ab = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (ab <= tol) return Math.hypot(p[0] - a[0], p[1] - a[1]) <= tol;
    const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    if (Math.abs(cross) / ab > tol) return false;
    const dot = (p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1]);
    return dot >= -tol * ab && dot <= ab * ab + tol * ab;
  }

  function findFoldedCreaseMatches(faces, points, creases) {
    if (!points || !points.length || !creases || !creases.length) return [];
    let pMinX = Infinity;
    let pMaxX = -Infinity;
    let pMinY = Infinity;
    let pMaxY = -Infinity;
    for (const p of points) {
      if (p[0] < pMinX) pMinX = p[0];
      if (p[0] > pMaxX) pMaxX = p[0];
      if (p[1] < pMinY) pMinY = p[1];
      if (p[1] > pMaxY) pMaxY = p[1];
    }
    const paperExtent = Math.max(pMaxX - pMinX, pMaxY - pMinY, 1.0);
    const tol = Math.max(1e-5 * paperExtent, 1e-6);

    const matches = [];
    for (const c of creases) {
      const u = c.u;
      const v = c.v;
      if (u < 0 || v < 0 || u >= points.length || v >= points.length) continue;
      const pu = points[u];
      const pv = points[v];
      if (Math.hypot(pv[0] - pu[0], pv[1] - pu[1]) <= tol) continue;

      const incident = [];
      for (let fi = 0; fi < faces.length; fi++) {
        const orig = faces[fi].original || [];
        const n = orig.length;
        let hasEdge = false;
        for (let i = 0; i < n; i++) {
          const e0 = orig[i];
          const e1 = orig[(i + 1) % n];
          if (
            (Math.hypot(e0[0] - pu[0], e0[1] - pu[1]) <= tol &&
              Math.hypot(e1[0] - pv[0], e1[1] - pv[1]) <= tol) ||
            (Math.hypot(e0[0] - pv[0], e0[1] - pv[1]) <= tol &&
              Math.hypot(e1[0] - pu[0], e1[1] - pu[1]) <= tol)
          ) {
            hasEdge = true;
            break;
          }
          if (pointOnSegment2d(pu, e0, e1, tol) && pointOnSegment2d(pv, e0, e1, tol)) {
            hasEdge = true;
            break;
          }
        }
        if (hasEdge) incident.push(fi);
      }

      if (incident.length >= 2) {
        const f0 = faces[incident[0]];
        const iso = f0.isometry;
        let fu = null;
        let fv = null;
        if (Array.isArray(iso) && iso.length === 6) {
          fu = [iso[0] * pu[0] + iso[1] * pu[1] + iso[4], iso[2] * pu[0] + iso[3] * pu[1] + iso[5]];
          fv = [iso[0] * pv[0] + iso[1] * pv[1] + iso[4], iso[2] * pv[0] + iso[3] * pv[1] + iso[5]];
        } else {
          const orig0 = f0.original || [];
          const fold0 = f0.folded || [];
          for (let i = 0; i < orig0.length && i < fold0.length; i++) {
            if (Math.hypot(orig0[i][0] - pu[0], orig0[i][1] - pu[1]) <= tol) fu = fold0[i];
            if (Math.hypot(orig0[i][0] - pv[0], orig0[i][1] - pv[1]) <= tol) fv = fold0[i];
          }
        }
        if (fu && fv) {
          matches.push({
            idxA: incident[0],
            idxB: incident[1],
            fu,
            fv,
            type: String(c.type || "U").toUpperCase(),
          });
        }
      }
    }
    return matches;
  }

  function addExtrudedPrismFacets(facets, poly2d, z0, z1, topColor, botColor, sideColor) {
    if (!poly2d || poly2d.length < 3) return;
    let area2 = 0;
    for (let i = 0; i < poly2d.length; i++) {
      const a = poly2d[i];
      const b = poly2d[(i + 1) % poly2d.length];
      area2 += a[0] * b[1] - b[0] * a[1];
    }
    const pts = area2 >= 0 ? poly2d : [...poly2d].reverse();
    const top = pts.map(([x, y]) => [x, y, z1]);
    const bot = pts.map(([x, y]) => [x, y, z0]).reverse();

    const tc = topColor;
    const bc = botColor || { hue: tc.hue, sat: tc.sat, light: Math.max(24, tc.light - 8) };
    const sc = sideColor || {
      hue: tc.hue,
      sat: Math.max(14, tc.sat - 10),
      light: Math.max(26, tc.light - 14),
    };

    facets.push({ pts: top, normal: [0, 0, 1], ...tc, stroke: "rgba(15, 23, 42, 0.42)" });
    facets.push({ pts: bot, normal: [0, 0, -1], ...bc, stroke: "rgba(15, 23, 42, 0.42)" });

    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 1e-9) continue;
      const nx = dy / len;
      const ny = -dx / len;
      facets.push({
        pts: [
          [a[0], a[1], z0],
          [b[0], b[1], z0],
          [b[0], b[1], z1],
          [a[0], a[1], z1],
        ],
        normal: [nx, ny, 0],
        ...sc,
        stroke: "rgba(15, 23, 42, 0.30)",
      });
    }
  }

  function addFoldBendFacets(
    facets,
    spineLines,
    sa,
    sb,
    nOut,
    zLo0,
    zLo1,
    zHi0,
    zHi1,
    outerColor,
    innerColor,
    capColor,
    creaseType,
    segments = 10
  ) {
    const dx = sb[0] - sa[0];
    const dy = sb[1] - sa[1];
    const len = Math.hypot(dx, dy);
    const nMag = Math.hypot(nOut[0], nOut[1]);
    if (len < 1e-7 || nMag < 1e-7 || zHi1 <= zLo0 + 1e-7) return;

    const euX = nOut[0] / nMag;
    const euY = nOut[1] / nMag;
    const ewX = euY;
    const ewY = -euX;
    const forward = dx * ewX + dy * ewY >= 0;
    const pStart = forward ? sa : sb;
    const pEnd = forward ? sb : sa;

    const zC = 0.5 * (zLo0 + zHi1);
    const rOut = 0.5 * (zHi1 - zLo0);
    const rIn = Math.max(0, 0.5 * (zHi0 - zLo1));

    const outer = [];
    const inner = [];
    for (let k = 0; k <= segments; k++) {
      const theta = -0.5 * Math.PI + Math.PI * (k / segments);
      const ct = k === 0 || k === segments ? 0 : Math.cos(theta);
      const st = k === 0 ? -1 : k === segments ? 1 : Math.sin(theta);
      outer.push([rOut * ct, zC + rOut * st]);
      if (rIn > 1e-5) {
        inner.push([rIn * ct, zC + rIn * st]);
      }
    }

    const toStart = (uv) => [pStart[0] + uv[0] * euX, pStart[1] + uv[0] * euY, uv[1]];
    const toEnd = (uv) => [pEnd[0] + uv[0] * euX, pEnd[1] + uv[0] * euY, uv[1]];

    // Smooth curved outer shell (outward radial normal)
    for (let k = 0; k < segments; k++) {
      const thMid = -0.5 * Math.PI + Math.PI * ((k + 0.5) / segments);
      const cMid = Math.cos(thMid);
      const sMid = Math.sin(thMid);
      facets.push({
        pts: [toStart(outer[k]), toStart(outer[k + 1]), toEnd(outer[k + 1]), toEnd(outer[k])],
        normal: [euX * cMid, euY * cMid, sMid],
        ...outerColor,
        stroke: "same",
      });
    }

    // Smooth curved inner shell when hollow C-arch (inward radial normal)
    if (rIn > 1e-5) {
      for (let k = 0; k < segments; k++) {
        const thMid = -0.5 * Math.PI + Math.PI * ((k + 0.5) / segments);
        const cMid = Math.cos(thMid);
        const sMid = Math.sin(thMid);
        facets.push({
          pts: [toStart(inner[k + 1]), toStart(inner[k]), toEnd(inner[k]), toEnd(inner[k + 1])],
          normal: [-euX * cMid, -euY * cMid, -sMid],
          ...innerColor,
          stroke: "same",
        });
      }
    }

    // C-shaped / D-shaped cross-section end-caps at pStart (-eW) and pEnd (+eW)
    const capLoop =
      rIn > 1e-5 ? outer.concat([...inner].reverse()) : outer.concat([[0, 0.5 * (zLo1 + zHi0)]]);
    facets.push({
      pts: capLoop.map(toEnd),
      normal: [ewX, ewY, 0],
      ...capColor,
      stroke: "rgba(15, 23, 42, 0.58)",
    });
    facets.push({
      pts: [...capLoop].reverse().map(toStart),
      normal: [-ewX, -ewY, 0],
      ...capColor,
      stroke: "rgba(15, 23, 42, 0.58)",
    });

    // Optional outer fold spine highlight along theta = 0
    const spineStart = toStart([rOut, zC]);
    const spineEnd = toEnd([rOut, zC]);
    spineLines.push({
      a: spineStart,
      b: spineEnd,
      normal: [euX, euY, 0],
      type: creaseType,
    });
  }

  function parseFold3dAnglesSpec(spec) {
    const map = new Map();
    if (!spec || typeof spec !== "string") return map;
    for (const raw of spec.split(",")) {
      const tok = raw.trim();
      if (!tok || !tok.includes(":")) continue;
      const [cidStr, degStr] = tok.split(":", 2);
      const cid = parseInt(cidStr.trim(), 10);
      const deg = parseFloat(degStr.trim());
      if (Number.isInteger(cid) && Number.isFinite(deg)) {
        map.set(cid, deg);
      }
    }
    return map;
  }

  function computeFold3dPreviewIsometries(faces, points, creases, curlDeg, anglesSpec) {
    const nFaces = faces.length;
    const anglesMap = parseFold3dAnglesSpec(anglesSpec);
    const defaultMag = Number.isFinite(curlDeg) ? curlDeg : anglesMap.size > 0 ? 0 : 180;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of points || []) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    const paperExtent = Math.max(maxX - minX, maxY - minY, 1.0);
    const tol = Math.max(1e-5 * paperExtent, 1e-6);

    const signedArea2d = (poly) => {
      let acc = 0;
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        acc += a[0] * b[1] - b[0] * a[1];
      }
      return 0.5 * acc;
    };
    const ptOnSeg = (p, a, b) => {
      const ab = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (ab <= tol) return Math.hypot(p[0] - a[0], p[1] - a[1]) <= tol;
      const cr = Math.abs((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]));
      if (cr / ab > tol) return false;
      const dot = (p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1]);
      return dot >= -tol * ab && dot <= ab * ab + tol * ab;
    };
    const ccwFaces = faces.map((f) => {
      const pts = (f.original || []).map((p) => [Number(p[0]), Number(p[1])]);
      if (signedArea2d(pts) < 0) pts.reverse();
      return pts;
    });

    const adj = Array.from({ length: nFaces }, () => []);
    for (const c of creases || []) {
      const pu = points[c.u];
      const pv = points[c.v];
      if (!pu || !pv) continue;
      const u = [Number(pu[0]), Number(pu[1])];
      const v = [Number(pv[0]), Number(pv[1])];
      const ux = v[0] - u[0];
      const uy = v[1] - u[1];
      if (Math.hypot(ux, uy) <= tol) continue;

      let leftFace = -1;
      let rightFace = -1;
      for (let idx = 0; idx < nFaces; idx++) {
        const poly = ccwFaces[idx];
        let side = null;
        for (let i = 0; i < poly.length; i++) {
          const e0 = poly[i];
          const e1 = poly[(i + 1) % poly.length];
          if (Math.hypot(e0[0] - u[0], e0[1] - u[1]) <= tol && Math.hypot(e1[0] - v[0], e1[1] - v[1]) <= tol) {
            side = "L";
            break;
          }
          if (Math.hypot(e0[0] - v[0], e0[1] - v[1]) <= tol && Math.hypot(e1[0] - u[0], e1[1] - u[1]) <= tol) {
            side = "R";
            break;
          }
          if (ptOnSeg(u, e0, e1) && ptOnSeg(v, e0, e1)) {
            const dot = (e1[0] - e0[0]) * ux + (e1[1] - e0[1]) * uy;
            if (dot > 1e-9) {
              side = "L";
              break;
            }
            if (dot < -1e-9) {
              side = "R";
              break;
            }
          }
        }
        if (side === "L" && leftFace < 0) leftFace = idx;
        else if (side === "R" && rightFace < 0) rightFace = idx;
      }
      if (leftFace >= 0 && rightFace >= 0 && leftFace !== rightFace) {
        adj[leftFace].push({ child: rightFace, crease: c, pu: u, pv: v, side: "R" });
        adj[rightFace].push({ child: leftFace, crease: c, pu: u, pv: v, side: "L" });
      }
    }

    const I3 = [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ];
    const mul3 = (A, B) =>
      [0, 1, 2].map((i) =>
        [0, 1, 2].map((j) => A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j])
      );
    const mv3 = (M, v) => [
      M[0][0] * v[0] + M[0][1] * v[1] + M[0][2] * v[2],
      M[1][0] * v[0] + M[1][1] * v[1] + M[1][2] * v[2],
      M[2][0] * v[0] + M[2][1] * v[1] + M[2][2] * v[2],
    ];
    const rodrigues = (d, theta) => {
      const [dx, dy, dz] = d;
      const c = Math.cos(theta);
      const s = Math.sin(theta);
      const omc = 1 - c;
      return [
        [1 + omc * -(dy * dy + dz * dz), -s * dz + omc * dx * dy, s * dy + omc * dx * dz],
        [s * dz + omc * dx * dy, 1 + omc * -(dx * dx + dz * dz), -s * dx + omc * dy * dz],
        [-s * dy + omc * dx * dz, s * dx + omc * dy * dz, 1 + omc * -(dx * dx + dy * dy)],
      ];
    };
    const applyIso = (iso, p) => {
      const rp = mv3(iso.R, p);
      return [rp[0] + iso.t[0], rp[1] + iso.t[1], rp[2] + iso.t[2]];
    };

    const isos = new Array(nFaces).fill(null);
    let tearingWarnings = 0;
    const rotTol = 1e-4;
    const posTol = Math.max(1e-4 * paperExtent, 1e-4);

    for (let root = 0; root < nFaces; root++) {
      if (isos[root]) continue;
      isos[root] = { R: I3, t: [0, 0, 0] };
      const queue = [root];
      while (queue.length > 0) {
        const parent = queue.shift();
        const pIso = isos[parent];
        for (const edge of adj[parent]) {
          const cid = Number(edge.crease.id);
          const ctype = String(edge.crease.type || "M").toUpperCase();
          const magDeg = anglesMap.has(cid) ? anglesMap.get(cid) : defaultMag;
          const typeSign = ctype === "M" ? 1 : -1;
          const sideSign = edge.side === "R" ? -1 : 1;
          const theta = ((typeSign * sideSign * magDeg) * Math.PI) / 180;

          const dx = edge.pv[0] - edge.pu[0];
          const dy = edge.pv[1] - edge.pu[1];
          const len = Math.hypot(dx, dy);
          const axis = [dx / len, dy / len, 0];
          const origin = [edge.pu[0], edge.pu[1], 0];
          const Rstep = rodrigues(axis, theta);
          const Ra = mv3(Rstep, origin);
          const tStep = [origin[0] - Ra[0], origin[1] - Ra[1], origin[2] - Ra[2]];

          const Rnew = mul3(pIso.R, Rstep);
          const Rt = mv3(pIso.R, tStep);
          const tNew = [Rt[0] + pIso.t[0], Rt[1] + pIso.t[1], Rt[2] + pIso.t[2]];
          const cand = { R: Rnew, t: tNew };

          if (!isos[edge.child]) {
            isos[edge.child] = cand;
            queue.push(edge.child);
          } else {
            let maxRot = 0;
            for (let i = 0; i < 3; i++) {
              for (let j = 0; j < 3; j++) {
                maxRot = Math.max(maxRot, Math.abs(isos[edge.child].R[i][j] - cand.R[i][j]));
              }
            }
            let maxPos = 0;
            for (const op of faces[edge.child].original || []) {
              const pa = applyIso(isos[edge.child], [Number(op[0]), Number(op[1]), 0]);
              const pb = applyIso(cand, [Number(op[0]), Number(op[1]), 0]);
              maxPos = Math.max(
                maxPos,
                Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2])
              );
            }
            if (maxRot > rotTol || maxPos > posTol) {
              tearingWarnings++;
            }
          }
        }
      }
    }

    return { isos, ccwFaces, adj, applyIso, tearingWarnings, defaultMag };
  }

  function render3dPreview() {
    const res = state.solveResult;
    const canvas = els.canvas3d;
    if (!res || !canvas) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = canvas.clientWidth || 580;
    const cssH = canvas.clientHeight || 390;
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }

    const ctx = canvas.getContext("2d");
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    const facets = [];
    const spineLines = [];
    const targetSize = Number(state.print3dSize) || 100;
    let statsLabel = "";

    if (state.print3dMode === "folded" && Array.isArray(res.faces) && res.faces.length > 0) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let minLayer = Infinity;
      let maxLayer = -Infinity;
      for (const f of res.faces) {
        const lyr = typeof f.layer === "number" ? f.layer : 0;
        if (lyr < minLayer) minLayer = lyr;
        if (lyr > maxLayer) maxLayer = lyr;
        for (const p of f.folded || []) {
          if (p[0] < minX) minX = p[0];
          if (p[0] > maxX) maxX = p[0];
          if (p[1] < minY) minY = p[1];
          if (p[1] > maxY) maxY = p[1];
        }
      }
      const layerSpan = Math.max(0, maxLayer - minLayer);
      const span = Math.max(maxX - minX, maxY - minY, 1e-6);
      const scale = targetSize / span;
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;

      const t = Math.max(0.15, Number(state.print3dThickness) || 0.4);
      const numGaps = Math.max(1, layerSpan);
      const visualT = Math.max(
        targetSize * 0.005,
        Math.min(Math.max(t, targetSize * 0.012), (targetSize * 0.16) / (layerSpan + 1))
      );
      const explodeFrac = state.preview3dExplode / 40;
      const explodeGap = Math.min(
        (explodeFrac * targetSize * 0.52) / numGaps,
        explodeFrac * targetSize * 0.16
      );
      const pitchZ = visualT + explodeGap;
      const totalH = (layerSpan + 1) * pitchZ - explodeGap;
      const zMid = totalH * 0.5;

      const PAPER_FRONT = { hue: 210, sat: 64, light: 60 };
      const PAPER_BACK = { hue: 40, sat: 30, light: 86 };
      const PAPER_EDGE = { hue: 215, sat: 16, light: 74 };

      const faceInfos = [];
      for (const f of res.faces) {
        const lyrIdx = (typeof f.layer === "number" ? f.layer : 0) - minLayer;
        const poly = (f.folded || []).map(([x, y]) => [(x - cx) * scale, (y - cy) * scale]);
        const z0 = lyrIdx * pitchZ - zMid;
        const z1 = z0 + visualT;
        const iso = f.isometry;
        const det =
          Array.isArray(iso) && iso.length === 6 ? iso[0] * iso[3] - iso[1] * iso[2] : 1;
        const rightSideUp = det >= 0;

        let topColor;
        let botColor;
        let sideColor;
        if (state.preview3dColorMode === "paper") {
          topColor = rightSideUp ? PAPER_FRONT : PAPER_BACK;
          botColor = rightSideUp ? PAPER_BACK : PAPER_FRONT;
          sideColor = PAPER_EDGE;
        } else {
          const frac = layerSpan > 0 ? lyrIdx / layerSpan : 0;
          const hue = Math.round(212 - frac * 175);
          topColor = { hue, sat: 66, light: 62 };
          botColor = { hue, sat: 62, light: 54 };
          sideColor = { hue, sat: 52, light: 48 };
        }
        addExtrudedPrismFacets(facets, poly, z0, z1, topColor, botColor, sideColor);
        faceInfos.push({ poly, z0, z1, lyrIdx, rightSideUp, topColor, botColor });
      }

      let bendsAdded = 0;
      if (state.preview3dShowBends) {
        const matches = findFoldedCreaseMatches(res.faces, res.points, res.creases);
        for (const m of matches) {
          const infoA = faceInfos[m.idxA];
          const infoB = faceInfos[m.idxB];
          if (!infoA || !infoB || Math.abs(infoA.z0 - infoB.z0) <= 1e-6) continue;
          const lo = infoA.z0 < infoB.z0 ? infoA : infoB;
          const hi = infoA.z0 < infoB.z0 ? infoB : infoA;

          const sa = [(m.fu[0] - cx) * scale, (m.fu[1] - cy) * scale];
          const sb = [(m.fv[0] - cx) * scale, (m.fv[1] - cy) * scale];
          const segDx = sb[0] - sa[0];
          const segDy = sb[1] - sa[1];
          const segLen = Math.hypot(segDx, segDy);
          if (segLen < 1e-6) continue;

          const sideA = faceSideOfSegment2d(infoA.poly, sa, sb);
          const sideB = faceSideOfSegment2d(infoB.poly, sa, sb);
          if (sideA === 0 || sideA !== sideB) continue;

          const nLx = -segDy / segLen;
          const nLy = segDx / segLen;
          const nOut = [-sideA * nLx, -sideA * nLy];

          let outerColor;
          let innerColor;
          let capColor;
          if (state.preview3dColorMode === "paper") {
            // Outer surface of the U-bend smoothly continues lo's bottom & hi's top;
            // inner surface smoothly continues lo's top & hi's bottom.
            outerColor = lo.botColor;
            innerColor = lo.topColor;
            capColor =
              m.type === "M"
                ? { hue: 4, sat: 70, light: 64 }
                : m.type === "V"
                  ? { hue: 222, sat: 72, light: 62 }
                  : PAPER_EDGE;
          } else {
            const avgFrac = layerSpan > 0 ? (0.5 * (lo.lyrIdx + hi.lyrIdx)) / layerSpan : 0;
            const hue = Math.round(212 - avgFrac * 175);
            outerColor = { hue, sat: 64, light: 58 };
            innerColor = { hue, sat: 58, light: 50 };
            capColor = { hue, sat: 56, light: 46 };
          }

          addFoldBendFacets(
            facets,
            spineLines,
            sa,
            sb,
            nOut,
            lo.z0,
            lo.z1,
            hi.z0,
            hi.z1,
            outerColor,
            innerColor,
            capColor,
            m.type,
            10
          );
          bendsAdded++;
        }
      }
      statsLabel = `${res.faces.length} faces · ${layerSpan + 1} layer(s) · ${bendsAdded} fold bend(s)`;
    } else if (state.print3dMode === "fold3d" && Array.isArray(res.faces) && res.faces.length > 0) {
      const { isos, ccwFaces, adj, applyIso, tearingWarnings, defaultMag } =
        computeFold3dPreviewIsometries(
          res.faces,
          res.points || [],
          res.creases || [],
          Number(state.print3dCurl),
          state.print3dAngles
        );

      const rawPolys = [];
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;

      for (let i = 0; i < res.faces.length; i++) {
        const iso = isos[i];
        const pts3d = ccwFaces[i].map((p) => applyIso(iso, [p[0], p[1], 0]));
        rawPolys.push(pts3d);
        for (const p of pts3d) {
          if (p[0] < minX) minX = p[0];
          if (p[0] > maxX) maxX = p[0];
          if (p[1] < minY) minY = p[1];
          if (p[1] > maxY) maxY = p[1];
          if (p[2] < minZ) minZ = p[2];
          if (p[2] > maxZ) maxZ = p[2];
        }
      }

      const span = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 1e-6);
      const scale = targetSize / span;
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      const cz = (minZ + maxZ) * 0.5;
      const toView = (p) => [(p[0] - cx) * scale, (p[1] - cy) * scale, (p[2] - cz) * scale];

      const PAPER_FRONT = { hue: 210, sat: 64, light: 60 };
      const PAPER_BACK = { hue: 40, sat: 30, light: 86 };

      for (let i = 0; i < rawPolys.length; i++) {
        const pts = rawPolys[i].map(toView);
        const iso = isos[i];
        const norm = [iso.R[0][2], iso.R[1][2], iso.R[2][2]];
        let frontCol = PAPER_FRONT;
        let backCol = PAPER_BACK;
        if (state.preview3dColorMode !== "paper") {
          const frac = rawPolys.length > 1 ? i / (rawPolys.length - 1) : 0;
          const hue = Math.round(212 - frac * 175);
          frontCol = { hue, sat: 66, light: 62 };
          backCol = { hue, sat: 58, light: 50 };
        }
        facets.push({
          pts,
          normal: norm,
          hue: frontCol.hue,
          sat: frontCol.sat,
          light: frontCol.light,
          backHue: backCol.hue,
          backSat: backCol.sat,
          backLight: backCol.light,
          doubleSided: true,
          stroke: "rgba(30, 41, 59, 0.45)",
        });
      }

      const drawnCreases = new Set();
      for (let fIdx = 0; fIdx < adj.length; fIdx++) {
        const iso = isos[fIdx];
        for (const edge of adj[fIdx]) {
          const cid = edge.crease.id;
          if (drawnCreases.has(cid)) continue;
          drawnCreases.add(cid);
          const a = toView(applyIso(iso, [edge.pu[0], edge.pu[1], 0]));
          const b = toView(applyIso(iso, [edge.pv[0], edge.pv[1], 0]));
          spineLines.push({
            a,
            b,
            normal: [0, 0, 1],
            alwaysVisible: true,
            type: String(edge.crease.type || "M").toUpperCase(),
          });
        }
      }

      const tearTag = tearingWarnings > 0 ? ` · ⚠ tearing (${tearingWarnings})` : "";
      statsLabel = `3D Fold · ${res.faces.length} faces · ${Math.round(defaultMag)}°${tearTag}`;
    } else if (Array.isArray(res.points) && res.points.length >= 3) {
      const nCorners = Math.max(3, Math.min(res.num_corners || 4, res.points.length));
      const corners = res.points.slice(0, nCorners);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of corners) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
      }
      const span = Math.max(maxX - minX, maxY - minY, 1e-6);
      const scale = targetSize / span;
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;

      const baseT = Math.max(0.5, Number(state.print3dBaseThickness) || 2.0);
      const basePoly = corners.map(([x, y]) => [(x - cx) * scale, (y - cy) * scale]);
      addExtrudedPrismFacets(
        facets,
        basePoly,
        -baseT * 0.5,
        baseT * 0.5,
        { hue: 214, sat: 18, light: 80 },
        { hue: 214, sat: 18, light: 72 },
        { hue: 214, sat: 14, light: 66 }
      );

      const creases = res.creases || [];
      const ridgeW = Math.max(1.2, targetSize * 0.016);
      let mCnt = 0;
      let vCnt = 0;
      for (const c of creases) {
        const pu = res.points[c.u];
        const pv = res.points[c.v];
        if (!pu || !pv) continue;
        const ax = (pu[0] - cx) * scale;
        const ay = (pu[1] - cy) * scale;
        const bx = (pv[0] - cx) * scale;
        const by = (pv[1] - cy) * scale;
        const dx = bx - ax;
        const dy = by - ay;
        const len = Math.hypot(dx, dy);
        if (len < 1e-6) continue;
        const nx = (-dy / len) * (ridgeW * 0.5);
        const ny = (dx / len) * (ridgeW * 0.5);
        const rect = [
          [ax - nx, ay - ny],
          [bx - nx, by - ny],
          [bx + nx, by + ny],
          [ax + nx, ay + ny],
        ];
        const ctype = c.type || "U";
        if (ctype === "M") {
          mCnt++;
          addExtrudedPrismFacets(facets, rect, baseT * 0.5, baseT * 0.5 + 2.4, {
            hue: 2,
            sat: 76,
            light: 54,
          });
        } else if (ctype === "V") {
          vCnt++;
          addExtrudedPrismFacets(facets, rect, baseT * 0.5, baseT * 0.5 + 1.3, {
            hue: 222,
            sat: 74,
            light: 52,
          });
        } else {
          addExtrudedPrismFacets(facets, rect, baseT * 0.5, baseT * 0.5 + 1.1, {
            hue: 274,
            sat: 62,
            light: 56,
          });
        }
      }
      statsLabel = `Plate · M:${mCnt} V:${vCnt} · Drag to rotate`;
    }

    els.preview3dStats.textContent = statsLabel || "No 3D geometry available";
    if (!facets.length) {
      ctx.restore();
      return;
    }

    // Object-space bounding sphere radius so dragging to rotate never wobbles zoom
    let maxR = 1e-6;
    for (const f of facets) {
      for (const p of f.pts) {
        const r = Math.hypot(p[0], p[1], p[2]);
        if (r > maxR) maxR = r;
      }
    }

    // Light direction in view space (top-left-front)
    const lightDir = [-0.35, -0.45, 0.82];
    const lightLen = Math.hypot(lightDir[0], lightDir[1], lightDir[2]);
    const lx = lightDir[0] / lightLen;
    const ly = lightDir[1] / lightLen;
    const lz = lightDir[2] / lightLen;

    const yaw = state.preview3dYaw;
    const pitch = state.preview3dPitch;
    const drawList = [];

    for (const f of facets) {
      let rNorm = rotate3d(f.normal, yaw, pitch);
      let hue = f.hue;
      let sat = f.sat;
      let baseLight = f.light;
      if (f.doubleSided) {
        if (rNorm[2] < 0) {
          rNorm = [-rNorm[0], -rNorm[1], -rNorm[2]];
          hue = f.backHue ?? f.hue;
          sat = f.backSat ?? f.sat;
          baseLight = f.backLight ?? f.light;
        }
      } else if (rNorm[2] < -0.05) {
        // Backface culling on closed watertight slabs & bends
        continue;
      }

      const rPts = f.pts.map((p) => rotate3d(p, yaw, pitch));
      let avgZ = 0;
      for (const rp of rPts) avgZ += rp[2];
      avgZ /= rPts.length;

      const ndotl = Math.max(0, rNorm[0] * lx + rNorm[1] * ly + rNorm[2] * lz);
      const lit = Math.min(95, Math.max(20, baseLight * (0.58 + 0.46 * ndotl)));
      drawList.push({
        kind: "poly",
        rPts,
        avgZ,
        hue,
        sat,
        lit,
        stroke: f.stroke,
      });
    }

    if (
      state.print3dMode === "fold3d" ||
      (state.preview3dColorMode === "paper" && state.preview3dShowBends)
    ) {
      for (const sp of spineLines) {
        if (!sp.alwaysVisible) {
          const rNorm = rotate3d(sp.normal, yaw, pitch);
          if (rNorm[2] < -0.1) continue;
        }
        const ra = rotate3d(sp.a, yaw, pitch);
        const rb = rotate3d(sp.b, yaw, pitch);
        drawList.push({
          kind: "spine",
          ra,
          rb,
          avgZ: 0.5 * (ra[2] + rb[2]) + 0.15,
          type: sp.type,
        });
      }
    }

    drawList.sort((a, b) => a.avgZ - b.avgZ);

    const viewScale = (Math.min(cssW, cssH) * 0.43 * state.preview3dZoom) / maxR;
    const ox = cssW * 0.5;
    const oy = cssH * 0.52;

    for (const item of drawList) {
      if (item.kind === "spine") {
        ctx.beginPath();
        ctx.moveTo(ox + item.ra[0] * viewScale, oy - item.ra[1] * viewScale);
        ctx.lineTo(ox + item.rb[0] * viewScale, oy - item.rb[1] * viewScale);
        ctx.strokeStyle =
          item.type === "M"
            ? "rgba(220, 38, 38, 0.85)"
            : item.type === "V"
              ? "rgba(30, 64, 175, 0.85)"
              : "rgba(126, 34, 206, 0.75)";
        ctx.lineWidth = 1.6;
        ctx.stroke();
        continue;
      }

      ctx.beginPath();
      for (let i = 0; i < item.rPts.length; i++) {
        const sx = ox + item.rPts[i][0] * viewScale;
        const sy = oy - item.rPts[i][1] * viewScale;
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.closePath();
      const fillCol = `hsl(${item.hue}, ${item.sat}%, ${item.lit.toFixed(1)}%)`;
      ctx.fillStyle = fillCol;
      ctx.fill();
      if (item.stroke === "same") {
        ctx.strokeStyle = fillCol;
        ctx.lineWidth = 0.6;
        ctx.stroke();
      } else if (item.stroke) {
        ctx.strokeStyle = item.stroke;
        ctx.lineWidth = 0.85;
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  // ============================================================================
  // Event Binding
  // ============================================================================

  function bindEvents() {
    for (const btn of els.toolBtns) {
      btn.addEventListener("click", () => setTool(btn.dataset.tool));
    }

    els.chkBypassZ3.addEventListener("change", () => {
      state.bypassZ3 = els.chkBypassZ3.checked;
      state.picks = [];
      if (state.bypassZ3 && !["select", "remove", "fold1", "fold2"].includes(state.tool)) {
        state.tool = "fold1";
      }
      render();
      showToast(
        state.bypassZ3
          ? "Bypass Z3 enabled: O1 (finite segment) & O2 only — no SAT validation"
          : "Standard Z3 mode restored (O1–O7)",
        "info",
        2600
      );
    });

    els.btnSplitAll.addEventListener("click", () => splitAllAtCrossings());

    els.btnSegToggleCrease.addEventListener("click", () => {
      if (state.selectedSegmentId) toggleLineGuideStatus(state.selectedSegmentId);
    });
    els.btnSegSplit.addEventListener("click", () => {
      if (state.selectedSegmentId) startSplitForSegment(state.selectedSegmentId);
    });
    els.btnSegDelete.addEventListener("click", () => {
      if (state.selectedSegmentId) removeSegment(state.selectedSegmentId);
    });

    els.btnCreateFold.addEventListener("click", () => applyCurrentTool());
    els.btnResetPick.addEventListener("click", () => {
      state.picks = [];
      render();
    });

    els.chkAutoApply.addEventListener("change", () => {
      state.autoApply = els.chkAutoApply.checked;
    });

    els.chkGrid.addEventListener("change", () => {
      state.showGrid = els.chkGrid.checked;
      render();
    });

    els.selectGridType.addEventListener("change", () => {
      state.gridType = els.selectGridType.value === "triangle" ? "triangle" : "square";
      state.selectedGridLine = null;
      render();
    });

    els.inputGridN.addEventListener("change", () => {
      state.gridN = Math.max(1, Math.min(24, parseInt(els.inputGridN.value, 10) || 4));
      els.inputGridN.value = String(state.gridN);
      render();
    });

    els.inputGridM.addEventListener("change", () => {
      state.gridM = Math.max(1, Math.min(24, parseInt(els.inputGridM.value, 10) || 4));
      els.inputGridM.value = String(state.gridM);
      render();
    });

    for (const chip of document.querySelectorAll(".chip[data-grid]")) {
      chip.addEventListener("click", () => {
        const [n, m] = chip.dataset.grid.split(",").map(Number);
        state.gridN = n;
        state.gridM = m;
        state.showGrid = true;
        els.chkGrid.checked = true;
        els.inputGridN.value = String(n);
        els.inputGridM.value = String(m);
        render();
      });
    }

    els.chkLabels.addEventListener("change", () => {
      state.showLabels = els.chkLabels.checked;
      render();
    });

    els.btnToggleGridCrease.addEventListener("click", () => {
      if (state.selectedGridLine) {
        toggleGridCrease(
          state.selectedGridLine.id,
          state.selectedGridLine.seg || null,
          state.selectedGridLine.label || null
        );
      }
    });

    for (const btn of els.rightTabBtns) {
      btn.addEventListener("click", () => {
        state.rightTab = btn.dataset.rightTab;
        renderPanels();
      });
    }

    els.chkMergePoints.addEventListener("change", () => {
      state.mergePoints = els.chkMergePoints.checked;
      els.selectMergeTol.disabled = !state.mergePoints;
      renderPanels();
    });

    els.selectMergeTol.addEventListener("change", () => {
      state.mergeTolerance = Number(els.selectMergeTol.value) || 1e-6;
      renderPanels();
    });

    for (const btn of document.querySelectorAll(".preset-btn[data-preset]")) {
      btn.addEventListener("click", () => loadPreset(btn.dataset.preset));
    }
    for (const btn of document.querySelectorAll(".preset-btn[data-test-file]")) {
      btn.addEventListener("click", () => loadTestFilePreset(btn.dataset.testFile));
    }

    els.btnUndo.addEventListener("click", () => undo());
    els.btnRedo.addEventListener("click", () => redo());
    els.btnClear.addEventListener("click", () => clearAll());

    const downloadLegacyIn = () => {
      const { text, graph } = generateInText(state.inExportScale);
      downloadTextFile("origami_pattern.in", text);
      showToast(
        `Downloaded origami_pattern.in (${graph.vertices.length} pts, ${graph.edges.length} edges, ${graph.mergedCount} merged, scale ${state.inExportScale}×)`,
        "success",
        3000
      );
    };

    els.btnExportIn.addEventListener("click", downloadLegacyIn);
    els.btnExportInPanel.addEventListener("click", downloadLegacyIn);
    els.btnPreviewInPanel.addEventListener("click", () => openPreview("in"));
    els.selectInScale.addEventListener("change", () => {
      const v = Number(els.selectInScale.value);
      state.inExportScale = v === 1 ? 1 : 100;
      if (!els.previewModal.classList.contains("hidden") && state.previewTab === "in") {
        updatePreviewModal();
      }
    });

    els.btnExportOri.addEventListener("click", () => {
      downloadTextFile("origami_pattern.ori", generateOriText());
      showToast("Downloaded origami_pattern.ori", "success", 2200);
    });

    els.btnPreviewIn.addEventListener("click", () => openPreview("in"));
    els.btnCloseModal.addEventListener("click", closePreview);
    els.modalBackdrop.addEventListener("click", closePreview);

    for (const btn of els.tabBtns) {
      btn.addEventListener("click", () => {
        state.previewTab = btn.dataset.tab;
        updatePreviewModal();
      });
    }

    els.btnCopyPreview.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(els.modalCode.textContent);
        showToast("Copied to clipboard", "success", 1800);
      } catch {
        showToast("Clipboard unavailable in this browser context", "error", 2500);
      }
    });

    els.btnDownloadPreview.addEventListener("click", () => {
      if (state.previewTab === "in") {
        downloadTextFile("origami_pattern.in", generateInText(state.inExportScale).text);
      } else {
        downloadTextFile("origami_pattern.ori", generateOriText());
      }
    });

    els.btnSolve.addEventListener("click", () => solve());
    els.btnSolvePanel.addEventListener("click", () => solve());

    els.selectSolveMode.addEventListener("change", () => {
      state.solveMode = els.selectSolveMode.value === "mv" ? "mv" : "global";
      renderPanels();
    });
    els.selectSolveEngine.addEventListener("change", () => {
      state.solveEngine = els.selectSolveEngine.value || "cegar";
    });

    els.chkSolveExtend.addEventListener("change", () => {
      state.solveExtend = els.chkSolveExtend.checked;
    });

    els.chkShowLayers.addEventListener("change", () => {
      state.showFaceLayers = els.chkShowLayers.checked;
      renderSvg();
    });

    els.btnClearMv.addEventListener("click", () => {
      state.mvAssignments = null;
      state.solveResult = null;
      render();
    });

    els.btnExportFoldJson.addEventListener("click", () => {
      if (!state.solveResult) return;
      const exportObj = { ...state.solveResult };
      delete exportObj.assignments; // keep clean schema matching `export` / handoff-3d-print.md
      downloadTextFile("origami_pattern.fold.json", JSON.stringify(exportObj, null, 2) + "\n");
      showToast("Downloaded origami_pattern.fold.json", "success", 2400);
    });

    // 3D Print Export & Interactive 3D Preview controls
    els.select3dMode.addEventListener("change", () => {
      const v = els.select3dMode.value;
      state.print3dMode = v === "plate" || v === "fold3d" ? v : "folded";
      renderPanels();
      if (!els.preview3dModal.classList.contains("hidden")) {
        open3dPreview();
      }
    });

    els.select3dFormat.addEventListener("change", () => {
      const v = els.select3dFormat.value;
      state.print3dFormat = v === "ascii" || v === "obj" ? v : "binary";
    });

    els.input3dSize.addEventListener("change", () => {
      const val = parseFloat(els.input3dSize.value);
      state.print3dSize = Number.isFinite(val) ? Math.max(10, Math.min(500, val)) : 100;
      els.input3dSize.value = String(state.print3dSize);
    });

    els.input3dThickness.addEventListener("change", () => {
      const val = parseFloat(els.input3dThickness.value);
      if (state.print3dMode === "folded") {
        state.print3dThickness = Number.isFinite(val) ? Math.max(0.1, Math.min(20, val)) : 0.4;
        els.input3dThickness.value = String(state.print3dThickness);
      } else if (state.print3dMode === "fold3d") {
        state.print3dCurl = Number.isFinite(val) ? Math.max(0, Math.min(180, val)) : 60;
        els.input3dThickness.value = String(state.print3dCurl);
        els.range3dCurl.value = String(state.print3dCurl);
        els.val3dCurl.textContent = `${Math.round(state.print3dCurl)}°`;
        if (!els.preview3dModal.classList.contains("hidden")) {
          render3dPreview();
        }
      } else {
        state.print3dBaseThickness = Number.isFinite(val) ? Math.max(0.2, Math.min(20, val)) : 2.0;
        els.input3dThickness.value = String(state.print3dBaseThickness);
      }
    });

    els.input3dAngles.addEventListener("change", () => {
      state.print3dAngles = els.input3dAngles.value.trim();
      if (!els.preview3dModal.classList.contains("hidden") && state.print3dMode === "fold3d") {
        render3dPreview();
      }
    });

    els.chk3dHinges.addEventListener("change", () => {
      state.print3dConnectHinges = els.chk3dHinges.checked;
    });

    els.btnExport3d.addEventListener("click", () => download3dMesh());
    els.btnDownload3dModal.addEventListener("click", () => download3dMesh());
    els.btnPreview3d.addEventListener("click", () => open3dPreview());
    els.btnClose3dModal.addEventListener("click", close3dPreview);
    els.modal3dBackdrop.addEventListener("click", close3dPreview);
    els.btnSide3dView.addEventListener("click", set3dEdgeView);
    els.btnReset3dView.addEventListener("click", reset3dView);

    els.range3dExplode.addEventListener("input", () => {
      state.preview3dExplode = Number(els.range3dExplode.value) || 0;
      render3dPreview();
    });

    els.range3dCurl.addEventListener("input", () => {
      state.print3dCurl = Number(els.range3dCurl.value) || 0;
      els.val3dCurl.textContent = `${Math.round(state.print3dCurl)}°`;
      if (state.print3dMode === "fold3d") {
        els.input3dThickness.value = String(state.print3dCurl);
      }
      render3dPreview();
    });

    els.chk3dPreviewBends.addEventListener("change", () => {
      state.preview3dShowBends = els.chk3dPreviewBends.checked;
      render3dPreview();
    });

    els.select3dColor.addEventListener("change", () => {
      state.preview3dColorMode = els.select3dColor.value === "layers" ? "layers" : "paper";
      render3dPreview();
    });

    let dragging3d = false;
    let lastDragX = 0;
    let lastDragY = 0;
    els.canvas3d.addEventListener("mousedown", (evt) => {
      dragging3d = true;
      lastDragX = evt.clientX;
      lastDragY = evt.clientY;
    });
    window.addEventListener("mousemove", (evt) => {
      if (!dragging3d) return;
      const dx = evt.clientX - lastDragX;
      const dy = evt.clientY - lastDragY;
      lastDragX = evt.clientX;
      lastDragY = evt.clientY;
      state.preview3dYaw += dx * 0.01;
      state.preview3dPitch = Math.max(-1.48, Math.min(1.48, state.preview3dPitch - dy * 0.01));
      render3dPreview();
    });
    window.addEventListener("mouseup", () => {
      dragging3d = false;
    });
    els.canvas3d.addEventListener(
      "wheel",
      (evt) => {
        evt.preventDefault();
        const factor = evt.deltaY < 0 ? 1.08 : 0.92;
        state.preview3dZoom = Math.max(0.45, Math.min(2.6, state.preview3dZoom * factor));
        render3dPreview();
      },
      { passive: false }
    );

    els.svg.addEventListener("mousemove", (evt) => {
      const pt = fromSvgPoint(evt);
      if (pt.x >= -0.05 && pt.x <= 1.05 && pt.y >= -0.05 && pt.y <= 1.05) {
        els.coordReadout.textContent = `x: ${pt.x.toFixed(3)} , y: ${pt.y.toFixed(3)}`;
      } else {
        els.coordReadout.textContent = "x: — , y: —";
      }
    });

    window.addEventListener("keydown", (evt) => {
      if (evt.target.tagName === "INPUT" || evt.target.tagName === "SELECT") return;
      if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === "z") {
        evt.preventDefault();
        if (evt.shiftKey) redo();
        else undo();
      } else if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === "y") {
        evt.preventDefault();
        redo();
      } else if (evt.key === "Escape") {
        if (!els.preview3dModal.classList.contains("hidden")) {
          close3dPreview();
        } else if (!els.previewModal.classList.contains("hidden")) {
          closePreview();
        } else if (state.picks.length > 0) {
          state.picks = [];
          render();
        } else {
          state.selectedGridLine = null;
          state.selectedSegmentId = null;
          setTool("select");
        }
      } else if (evt.key === "Enter" && !els.btnCreateFold.disabled) {
        applyCurrentTool();
      }
    });
  }

  window.OrigamiEditor = {
    state,
    computeActiveSegments,
    buildPlanarGraph,
    generateInText,
    generateOriText,
    splitAllAtCrossings,
    solve,
    download3dMesh,
    open3dPreview,
    loadPreset,
  };

  bindEvents();
  render();
  checkBackendHealth();
})();
