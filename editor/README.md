# Visual Origami Editor (`editor/`)

Lightweight web-based crease pattern designer for **Origami-Point-Flat-Folding-SAT**.
Constructs folds using the **Huzita–Justin axioms (O1–O7)**, validates every fold symbolically using `origami_smt_imported/` + **Z3** (without M/V assignment), supports optional grid guides/creases, and exports planarized **`.in`** crease patterns compatible with the C++ PFF solver.

## Architecture

```
Browser (editor/index.html + style.css + app.js)
  ├─ Interactive SVG canvas ([0,1]² unit square, corners LB, RB, RT, LT)
  └─ fetch() ──► Python server (editor/server.py, stdlib only)
                    ├─ GET  /api/health  ──► checks origami-query, z3, bin/main, and print3d
                    ├─ POST /api/fold    ──► origami_smt_imported/origami-query (Haskell + Z3)
                    ├─ POST /api/split   ──► validates line splitting at a point (Z3 isColinear + non-degenerate halves)
                    ├─ POST /api/solve   ──► bin/main --solve-json (C++23 + cvc5: local M/V & global flat-foldability)
                    └─ POST /api/print3d ──► scripts/print3d.py (STL binary/ASCII & OBJ 3D mesh export)
```

- **Source of truth:** ordered symbolic declarations (points, folds, intersections, grid creases), never floating-point clicks.
- **Exact validation:** grid points use exact rationals (`DEFINE name = a b c d`), and intersection points are referenced symbolically by name (`p = intersect L1 L2`), so numerical round-off never leaks into SMT validation.
- **No build step for the UI:** vanilla HTML, CSS, and JavaScript + SVG.

## Prerequisites

1. **GHC** (Haskell compiler, bundled `base`, `containers`, `mtl`, `parsec`, `process`) — used to compile `origami_smt_imported/Query.hs`.
2. **Z3** (`z3` binary on `PATH`) — solves the `QF_NRA` construction constraints emitted by `origami-query`.
3. **Python 3** (standard library only; no `pip` dependencies required).

On Ubuntu / Debian:

```bash
sudo apt install -y ghc z3
```

## Build & Run

From the repository root:

```bash
make          # builds C++ solver: bin/main
make query    # builds Haskell validator: origami_smt_imported/origami-query
make editor   # starts http://127.0.0.1:8000
```

Or run manually:

```bash
python3 editor/server.py
```

Then open **http://127.0.0.1:8000** in your browser.

Optional flags / environment variables:
- `--host` (default `127.0.0.1`), `--port` (default `8000`)
- `ORIGAMI_QUERY_BIN=/custom/path/to/origami-query`
- `ORIGAMI_SOLVER_BIN=/custom/path/to/bin/main`

## Using the Editor

- **Paper coordinates:** unit square `[0,1]²` with pre-existing corners `LB(0,0)`, `RB(1,0)`, `RT(1,1)`, `LT(0,1)`. Clicking any of the four paper edges when a tool asks for a line operand automatically declares the corresponding border reference (`Lbot`, `Lright`, `Ltop`, `Lleft`) as a non-crease guide.
- **Axioms (O1–O7):**
  - **O1 (`fold1`)**: line through 2 points (`P1`, `P2`)
  - **O2 (`fold2`)**: perpendicular bisector folding `P1` onto `P2`
  - **O3 (`fold3`)**: angle bisector folding `L1` onto `L2` (swap `L1`/`L2` for the other bisector)
  - **O4 (`fold4`)**: perpendicular to `L` passing through `P`
  - **O5 (`fold5_1` / `fold5_2`)**: fold `P` onto `L` passing through pivot `Q` (choose solution 1 or 2)
  - **O6 (`fold6_1` / `fold6_2` / `fold6_3`)**: fold `P1` onto `L1` and `P2` onto `L2` (choose solution 1, 2, or 3)
  - **O7 (`fold7`)**: fold `P` onto `L_target`, perpendicular to `L_perp`
  - **Intersect (`intersect`)**: create a symbolic named point at `L1 ∩ L2`
  - **Split Line (`SPL`)**: break an active line/segment at a point (`POST /api/split`); validates via Z3 (`CONSTRUCT isColinear`) that the point lies strictly on the line and that both resulting sub-segments have positive length, eliminating the original line and creating two independent segments that can be deleted, toggled, or split further.
  - **Remove Line (`DEL`)**: click any fold, split segment, or grid crease directly on the canvas to remove it immediately from the pattern and `.in` export (even if removing it breaks flat-foldability), while keeping downstream symbolic constructions intact and Undo/Redo-able.
  - **Split All Long Folds at Crossings**: batch action that finds every interior crossing among active creases, creates symbolic `intersect` points where needed, and splits all long folds into independent sub-segments in one Z3-validated, undoable step.
- **Grid:** toggleable `N×M` grid. Grid lines are **guides only** by default and are never exported as creases unless explicitly selected in **Select** mode and marked with **Mark as Crease**. Grid intersections can be picked directly as exact rational point operands.
- **Active Segments & History:** inspect active independent segments (toggle **Crease/Guide**, **Split**, or **Remove** individual halves without affecting siblings) or view the full symbolic **History** with cascading delete and **Undo / Redo** (`Ctrl+Z` / `Ctrl+Y`).
- **Export:**
  - **Download `.in`**: clips active creases to `[0,1]²`, splits segments at pairwise intersections and near T-junctions, transitively **merges coincident points** via Union-Find within the configurable merge tolerance (`1e-9` to `1e-4`, default `1e-6`, preserving exact corner coordinates `LB, RB, RT, LT` in CCW lowest-first order), drops zero-length/duplicate edges and unused non-corner vertices, and reports how many duplicate points were merged.
  - **Download `.ori`**: exports the symbolic `origami_smt` program for debugging or theorem proving.

### Feeding `.in` into the C++ PFF Solver

The C++ console's `intersections` command is idempotent and can always be re-run on exported files:

```text
insert g origami_pattern.in
intersections g g_planar
extend g_planar g_full
intersections g_full g_ready
mv_solve g_ready
```

## Integrated C++ Solver (`POST /api/solve`)

`POST /api/solve` invokes `./bin/main --solve-json <tmp.in> --mode <global|mv> [--extend] [--max-iters N]` without writing any files under `plot/` or calling `matplotlib`.

- **Global Flat-Fold (`global`):** enumerates local M/V assignments (`cvc5`) and runs the face-graph + layer-ordering global flat-foldability test (`fold_test`), returning `FOLDABLE`, `NOT_GLOBALLY_FOLDABLE` (with conflicting `cycle_creases` highlighted in amber), or `UNSAT` (all creases in purple `'U'`).
- **Local M/V Only (`mv`):** checks Maekawa–Justin / Kawasaki–Justin / Big-Little-Big only (`MV_SAT` or `UNSAT`).
- **SVG Overlay (`#layer-mv`):** solid red = Mountain (`M`), dashed dark blue = Valley (`V`), purple = Unassigned (`U`), amber glow = conflicting layer cycle, plus optional face layer labels (`L0, L1, …`).
- **`.fold.json` Download:** downloads the full folded-face JSON (`points`, `creases`, `faces` with `original`, `folded`, `layer`, `isometry`, `overlaps`, `cycle_faces`, `cycle_creases`) compatible with `scripts/print3d.py` and `documentation/handoff-3d-print.md`.

## 3D Print Export (`POST /api/print3d`) & 3D Preview

After running the solver, the **Flat-Foldability Solver** card displays a **3D Print Export** panel powered directly by `scripts/print3d.py`:

- **Folded Relief (Option A, `mode: "folded"`):** extrudes each globally flat-folded face into a watertight 3D slab at its exact `layer` height, with optional **Connect fold hinges** (`connect_hinges: true`) to join adjacent layers along shared creases into a single printable solid.
- **Crease Plate (Option B, `mode: "plate"`):** extrudes the flat paper polygon with raised Mountain (`M`) and Valley (`V`) crease ridges — also available for `MV_SAT` or `NOT_GLOBALLY_FOLDABLE` patterns.
- **Formats:** binary STL (`.stl`), ASCII STL (`.stl`), or Wavefront OBJ (`.obj`), with configurable XY size and layer/base thickness in mm.
- **Preview 3D:** interactive drag-to-rotate HTML5 `<canvas>` viewer with zoom and adjustable layer separation before downloading.

## Smoke Tests

Run the C++ CLI suite, the 3D-print unit suite, and the full editor end-to-end smoke test:

```bash
bash tests/run_cli_tests.sh
make print3d-test
bash editor/smoke_test.sh
```
