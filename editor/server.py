#!/usr/bin/env python3
"""
Visual Origami Editor HTTP server (stdlib only).

Serves static frontend assets from editor/ and exposes:
  - GET  /api/health  : backend + origami-query + z3 + C++ solver + print3d status
  - POST /api/fold    : serialize construction to .ori and validate via origami-query
                        using dependency-cone / connected-component decomposition
  - POST /api/split   : validate splitting a line/segment at a point (Z3 isColinear
                        + non-degenerate sub-segment check)
  - POST /api/solve   : run C++ solver (`bin/main --solve-json`) for local M/V or
                        global flat-foldability (faces, layers, conflict cycle)
  - POST /api/print3d : convert a solved .fold.json payload into a 3D-printable
                        STL (binary/ASCII) or OBJ mesh via scripts/print3d.py
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
from collections import OrderedDict
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

EDITOR_DIR = Path(__file__).resolve().parent
REPO_ROOT = EDITOR_DIR.parent
DEFAULT_QUERY_BIN = REPO_ROOT / "origami_smt_imported" / "origami-query"
DEFAULT_SOLVER_BIN = REPO_ROOT / "bin" / "main"
PRINT3D_SCRIPT = REPO_ROOT / "scripts" / "print3d.py"
FOLD3D_SCRIPT = REPO_ROOT / "scripts" / "fold3d.py"
_PRINT3D_MOD: Any = None
_FOLD3D_MOD: Any = None

IDENT_RE = re.compile(r"^[A-Za-z0-9_]+$")
GRID_LINE_RE = re.compile(r"^grid_(v|h)_(\d+)_(\d+)$")

FOLD_ARITY: dict[str, int] = {
    "fold1": 2,
    "fold2": 2,
    "fold3": 2,
    "fold4": 2,
    "fold5_1": 3,
    "fold5_2": 3,
    "fold6_1": 4,
    "fold6_2": 4,
    "fold6_3": 4,
    "fold7": 3,
    "intersect": 2,
}

LINE_ARG_INDICES: dict[str, set[int]] = {
    "fold1": set(),
    "fold2": set(),
    "fold3": {0, 1},
    "fold4": {1},
    "fold5_1": {2},
    "fold5_2": {2},
    "fold6_1": {1, 3},
    "fold6_2": {1, 3},
    "fold6_3": {1, 3},
    "fold7": {1, 2},
    "intersect": {0, 1},
}

DEFAULT_CORNERS: dict[str, dict[str, float]] = {
    "LB": {"x": 0.0, "y": 0.0},
    "RB": {"x": 1.0, "y": 0.0},
    "RT": {"x": 1.0, "y": 1.0},
    "LT": {"x": 0.0, "y": 1.0},
}

SPLIT_EPS = 1e-7
_QUERY_CACHE_MAX = 256
_QUERY_CACHE: OrderedDict[tuple[str, str, int], tuple[dict[str, dict[str, float]], dict[str, dict[str, float]]]] = OrderedDict()


class ValidationError(ValueError):
    """Raised when an API payload fails schema or syntax validation."""


def resolve_query_binary() -> Path:
    env_override = os.environ.get("ORIGAMI_QUERY_BIN")
    if env_override:
        return Path(env_override)
    return DEFAULT_QUERY_BIN


def resolve_solver_binary() -> Path:
    env_override = os.environ.get("ORIGAMI_SOLVER_BIN")
    if env_override:
        return Path(env_override)
    return DEFAULT_SOLVER_BIN


def check_ident(value: Any, label: str) -> str:
    if not isinstance(value, str) or not IDENT_RE.match(value):
        raise ValidationError(f"Invalid identifier for {label}: {value!r}")
    return value


def check_int(value: Any, label: str, *, min_value: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < min_value:
        raise ValidationError(f"Expected integer >= {min_value} for {label}: {value!r}")
    return value


def check_float(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValidationError(f"Expected finite number for {label}: {value!r}")
    return float(value)


def _ensure_grid_line_symbolic(
    grid_id: str,
    define_lines: list[str],
    stmt_lines: list[str],
    defined_points: set[str],
    defined_lines: set[str],
) -> str:
    """Materialize a grid line id (grid_v_k_t / grid_h_k_t) as a symbolic fold1 line."""
    m = GRID_LINE_RE.match(grid_id)
    if not m:
        raise ValidationError(f"Invalid grid line identifier: {grid_id!r}")
    orient, k_str, t_str = m.group(1), m.group(2), m.group(3)
    k, total = int(k_str), int(t_str)
    if total <= 0 or k < 0 or k > total:
        raise ValidationError(f"Out-of-range grid line fraction: {grid_id!r}")

    sym_line = f"_sym_{grid_id}"
    if sym_line in defined_lines:
        return sym_line

    if orient == "v":
        p1 = (f"_gp_{k}_{total}_0_1", k, total, 0, 1)
        p2 = (f"_gp_{k}_{total}_1_1", k, total, 1, 1)
    else:
        p1 = (f"_gp_0_1_{k}_{total}", 0, 1, k, total)
        p2 = (f"_gp_1_1_{k}_{total}", 1, 1, k, total)

    for pname, a, b, c, d in (p1, p2):
        if pname not in defined_points:
            define_lines.append(f"DEFINE {pname} = {a} {b} {c} {d}")
            defined_points.add(pname)

    stmt_lines.append(f"{sym_line} = fold1 {p1[0]} {p2[0]}")
    defined_lines.add(sym_line)
    return sym_line


def serialize_to_ori(
    declarations: list[dict[str, Any]],
    new_fold: dict[str, Any] | None = None,
    new_split: dict[str, Any] | None = None,
) -> str:
    """
    Serialize frontend construction declarations into an origami_smt .ori program.

    Parser.hs requires the strict section ordering:
      1. DEFINE <name> = <a> <b> <c> <d>
      2. <name> = <op> <arg1> <arg2> ...
      3. CONSTRUCT <constraint>
    """
    if not isinstance(declarations, list):
        raise ValidationError("'declarations' must be a list")

    define_lines: list[str] = []
    stmt_lines: list[str] = []
    construct_lines: list[str] = []

    defined_points: set[str] = set(DEFAULT_CORNERS.keys())
    defined_lines: set[str] = set()
    line_aliases: dict[str, str] = {}

    def resolve_line_ref(ref: str) -> str:
        seen: set[str] = set()
        cur = ref
        while cur in line_aliases and cur not in seen:
            seen.add(cur)
            cur = line_aliases[cur]
        if GRID_LINE_RE.match(cur):
            return _ensure_grid_line_symbolic(
                cur, define_lines, stmt_lines, defined_points, defined_lines
            )
        return cur

    def process_split_decl(spec: dict[str, Any], ctx: str) -> None:
        target = check_ident(spec.get("target"), f"{ctx}.target")
        point = check_ident(spec.get("point"), f"{ctx}.point")
        left = check_ident(spec.get("left"), f"{ctx}.left")
        right = check_ident(spec.get("right"), f"{ctx}.right")
        raw_root = spec.get("root_line") or target
        root = resolve_line_ref(check_ident(raw_root, f"{ctx}.root_line"))
        line_aliases[left] = root
        line_aliases[right] = root
        construct_lines.append(f"CONSTRUCT isColinear {point} {root}")

    for idx, decl in enumerate(declarations):
        if not isinstance(decl, dict):
            raise ValidationError(f"Declaration #{idx} must be an object")

        dtype = decl.get("type")
        if dtype in ("crease", "remove_segment"):
            continue

        if dtype == "point":
            name = check_ident(decl.get("name"), f"declarations[{idx}].name")
            kind = decl.get("kind")
            if kind == "grid":
                a = check_int(decl.get("a"), f"{name}.a", min_value=0)
                b = check_int(decl.get("b"), f"{name}.b", min_value=1)
                c = check_int(decl.get("c"), f"{name}.c", min_value=0)
                d = check_int(decl.get("d"), f"{name}.d", min_value=1)
                if name not in defined_points:
                    define_lines.append(f"DEFINE {name} = {a} {b} {c} {d}")
                    defined_points.add(name)
            elif kind == "intersect":
                l1 = resolve_line_ref(check_ident(decl.get("l1"), f"{name}.l1"))
                l2 = resolve_line_ref(check_ident(decl.get("l2"), f"{name}.l2"))
                stmt_lines.append(f"{name} = intersect {l1} {l2}")
                defined_points.add(name)
            else:
                raise ValidationError(f"Unsupported point kind for {name}: {kind!r}")
            continue

        if dtype == "line":
            name = check_ident(decl.get("name"), f"declarations[{idx}].name")
            op = decl.get("fold") or decl.get("op")
            args = decl.get("args")
            stmt_lines.append(format_op_stmt(name, op, args, f"declarations[{idx}]", resolve_line_ref))
            defined_lines.add(name)
            continue

        if dtype == "split":
            process_split_decl(decl, f"declarations[{idx}]")
            continue

        raise ValidationError(f"Unsupported declaration type at #{idx}: {dtype!r}")

    if new_fold is not None:
        if not isinstance(new_fold, dict):
            raise ValidationError("'fold' must be an object or null")
        name = check_ident(new_fold.get("name"), "fold.name")
        op = new_fold.get("op") or new_fold.get("fold")
        args = new_fold.get("args")
        stmt_lines.append(format_op_stmt(name, op, args, "fold", resolve_line_ref))

    if new_split is not None:
        if not isinstance(new_split, dict):
            raise ValidationError("'split' must be an object or null")
        process_split_decl(new_split, "split")

    all_lines = define_lines + stmt_lines + construct_lines
    if not all_lines:
        return ""
    return "\n".join(all_lines) + "\n"


def format_op_stmt(
    name: str,
    op: Any,
    args: Any,
    context: str,
    resolve_line_ref: Any,
) -> str:
    if not isinstance(op, str) or op not in FOLD_ARITY:
        raise ValidationError(f"Unsupported fold operation in {context}: {op!r}")
    if not isinstance(args, list) or len(args) != FOLD_ARITY[op]:
        raise ValidationError(
            f"Operation '{op}' in {context} expects {FOLD_ARITY[op]} args, got {args!r}"
        )
    l_indices = LINE_ARG_INDICES[op]
    checked_args = []
    for i, a in enumerate(args):
        ident = check_ident(a, f"{context}.args[{i}]")
        if i in l_indices:
            ident = resolve_line_ref(ident)
        checked_args.append(ident)
    return f"{name} = {op} " + " ".join(checked_args)


# ============================================================================
# Dependency-Cone & Connected-Component Slicing
# ============================================================================

def _decl_symbols(decl: dict[str, Any]) -> tuple[set[str], set[str]]:
    """Return (defined_names, referenced_names) for a symbolic declaration."""
    dtype = decl.get("type")
    if dtype in ("crease", "remove_segment"):
        return set(), set()
    if dtype == "point":
        name = decl.get("name", "")
        if decl.get("kind") == "intersect":
            refs = {decl.get("l1", ""), decl.get("l2", "")}
            return {name}, refs - set(DEFAULT_CORNERS) - {""}
        return {name}, set()
    if dtype == "line":
        name = decl.get("name", "")
        refs = set(decl.get("args") or [])
        return {name}, refs - set(DEFAULT_CORNERS) - {""}
    if dtype == "split":
        defs = {decl.get("left", ""), decl.get("right", "")} - {""}
        refs = {decl.get("target", ""), decl.get("root_line", ""), decl.get("point", "")}
        return defs, refs - set(DEFAULT_CORNERS) - {""}
    return set(), set()


def extract_dependency_cone(
    declarations: list[dict[str, Any]],
    seed_refs: set[str],
) -> list[dict[str, Any]]:
    """
    Keep only the minimal ordered subset of `declarations` required to define
    `seed_refs` (transitively). Unrelated folds on other parts of the paper are
    excluded so Z3 never wastes time re-solving unrelated nonlinear constraints.
    """
    needed = set(seed_refs) - set(DEFAULT_CORNERS) - {""}
    kept_indices: set[int] = set()

    # Walk backwards in reverse topological order
    for idx in range(len(declarations) - 1, -1, -1):
        defs, refs = _decl_symbols(declarations[idx])
        if defs & needed:
            kept_indices.add(idx)
            needed |= refs

    return [declarations[i] for i in range(len(declarations)) if i in kept_indices]


def partition_connected_components(declarations: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """
    Split symbolic declarations into independent connected components so
    unrelated nonlinear constructions are solved separately by Z3.
    """
    symbolic: list[tuple[int, dict[str, Any], set[str], set[str]]] = []
    for idx, d in enumerate(declarations):
        defs, refs = _decl_symbols(d)
        if defs or refs:
            symbolic.append((idx, d, defs, refs))

    if not symbolic:
        return []

    parent = list(range(len(symbolic)))

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def unite(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            if ra < rb:
                parent[rb] = ra
            else:
                parent[ra] = rb

    sym_owner: dict[str, int] = {}
    for pos, (_idx, _d, defs, refs) in enumerate(symbolic):
        for s in defs | refs:
            if s in sym_owner:
                unite(pos, sym_owner[s])
            else:
                sym_owner[s] = pos

    groups: dict[int, list[dict[str, Any]]] = {}
    for pos, (_idx, d, _defs, _refs) in enumerate(symbolic):
        r = find(pos)
        groups.setdefault(r, []).append(d)

    return [groups[k] for k in sorted(groups)]


def parse_query_output(stdout: str) -> tuple[dict[str, dict[str, float]], dict[str, dict[str, float]]]:
    lines: dict[str, dict[str, float]] = {}
    points: dict[str, dict[str, float]] = {}
    for raw_line in stdout.splitlines():
        parts = raw_line.strip().split()
        if not parts:
            continue
        tag = parts[0]
        if tag == "LINE" and len(parts) == 6:
            _, name, x1, y1, x2, y2 = parts
            if name.startswith("_sym_"):
                continue
            lines[name] = {
                "x1": float(x1),
                "y1": float(y1),
                "x2": float(x2),
                "y2": float(y2),
            }
        elif tag == "POINT" and len(parts) == 4:
            _, name, x, y = parts
            if name.startswith("_gp_"):
                continue
            points[name] = {"x": float(x), "y": float(y)}
    return lines, points


def run_origami_query(
    ori_source: str,
    timeout_sec: float = 25.0,
    *,
    op_hint: str | None = None,
) -> tuple[int, dict[str, Any]]:
    if not ori_source.strip():
        return HTTPStatus.OK, {
            "valid": True,
            "lines": {},
            "points": dict(DEFAULT_CORNERS),
            "ori": "",
        }

    query_bin = resolve_query_binary()
    if not query_bin.is_file() or not os.access(query_bin, os.X_OK):
        return HTTPStatus.SERVICE_UNAVAILABLE, {
            "valid": False,
            "reason": "MISSING_BINARY",
            "message": (
                f"Haskell validator binary not found at {query_bin}. "
                "Build it with: cd origami_smt_imported && ghc -O2 Query.hs -o origami-query"
            ),
        }

    if shutil.which("z3") is None:
        return HTTPStatus.SERVICE_UNAVAILABLE, {
            "valid": False,
            "reason": "MISSING_Z3",
            "message": "Z3 solver ('z3') is not installed or not on PATH.",
        }

    try:
        bin_mtime = query_bin.stat().st_mtime_ns
    except OSError:
        bin_mtime = 0
    cache_key = (str(query_bin), ori_source, bin_mtime)
    cached = _QUERY_CACHE.get(cache_key)
    if cached is not None:
        _QUERY_CACHE.move_to_end(cache_key)
        lines, points = cached
        return HTTPStatus.OK, {
            "valid": True,
            "lines": dict(lines),
            "points": dict(points),
            "ori": ori_source,
        }

    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", suffix=".ori", prefix="origami_", delete=False, encoding="utf-8"
        ) as fh:
            fh.write(ori_source)
            tmp_path = fh.name

        proc = subprocess.run(
            [str(query_bin), tmp_path],
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return HTTPStatus.OK, {
            "valid": False,
            "reason": "TIMEOUT",
            "message": f"Fold validation timed out after {timeout_sec:.0f}s.",
            "ori": ori_source,
        }
    except OSError as exc:
        return HTTPStatus.INTERNAL_SERVER_ERROR, {
            "valid": False,
            "reason": "EXEC_ERROR",
            "message": f"Failed to execute origami-query: {exc}",
        }
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    if proc.returncode == 0:
        lines, points = parse_query_output(proc.stdout)
        _QUERY_CACHE[cache_key] = (lines, points)
        if len(_QUERY_CACHE) > _QUERY_CACHE_MAX:
            _QUERY_CACHE.popitem(last=False)
        return HTTPStatus.OK, {
            "valid": True,
            "lines": dict(lines),
            "points": dict(points),
            "ori": ori_source,
        }

    stdout_first = (proc.stdout.strip().splitlines() or [""])[0].strip()
    stderr_msg = proc.stderr.strip()

    if stdout_first == "TIMEOUT" or "timeout" in stderr_msg.lower() or "Z3 returned unknown" in stderr_msg:
        return HTTPStatus.OK, {
            "valid": False,
            "reason": "TIMEOUT",
            "message": "Z3 solver timed out on this nonlinear constraint (try simpler operands or split into smaller steps).",
            "ori": ori_source,
        }

    if stdout_first == "ERROR" or "Model parse error:" in stderr_msg:
        return HTTPStatus.OK, {
            "valid": False,
            "reason": "SOLVER_ERROR",
            "message": f"Validator error: {stderr_msg or 'unexpected solver failure'}",
            "ori": ori_source,
        }

    if op_hint == "intersect":
        message = "lines do not intersect inside the unit square [0,1]^2 (parallel or intersection lies outside the paper)"
    else:
        message = "no fold line satisfies this axiom for the given operands"

    if stderr_msg and "Query error:" in stderr_msg:
        detail = stderr_msg.split("Query error:", 1)[1].strip()
        if "divide by zero" in detail:
            message = "degenerate operands (parallel or coincident geometry)"
        else:
            message = f"invalid construction: {detail}"

    return HTTPStatus.OK, {
        "valid": False,
        "reason": "UNSAT",
        "message": message,
        "ori": ori_source,
    }


def evaluate_construction(
    declarations: list[dict[str, Any]],
    new_fold: dict[str, Any] | None = None,
) -> tuple[int, dict[str, Any]]:
    """
    Validate and evaluate a construction using dependency-cone / component
    decomposition so unrelated folds never slow down Z3, while still returning
    complete `lines`, `points`, and `ori` maps.
    """
    # Always validate full schema & compute full .ori upfront
    full_ori = serialize_to_ori(declarations, new_fold=new_fold)
    if not full_ori.strip():
        return HTTPStatus.OK, {
            "valid": True,
            "lines": {},
            "points": dict(DEFAULT_CORNERS),
            "ori": "",
        }

    merged_lines: dict[str, dict[str, float]] = {}
    merged_points: dict[str, dict[str, float]] = dict(DEFAULT_CORNERS)

    # If a new fold/intersect is being tested, validate its exact dependency cone first!
    if new_fold is not None:
        op_hint = new_fold.get("op") or new_fold.get("fold")
        seed_refs = set(new_fold.get("args") or [])
        cone = extract_dependency_cone(declarations, seed_refs)
        cone_ori = serialize_to_ori(cone, new_fold=new_fold)
        status, res = run_origami_query(cone_ori, op_hint=op_hint)
        if status != HTTPStatus.OK or not res.get("valid"):
            res["ori"] = full_ori
            return status, res
        merged_lines.update(res.get("lines", {}))
        merged_points.update(res.get("points", {}))

        # Populate any remaining independent components (usually instant cache hits)
        for comp in partition_connected_components(declarations):
            comp_defs = set()
            for d in comp:
                defs, _ = _decl_symbols(d)
                comp_defs |= defs
            if comp_defs and comp_defs.issubset(set(merged_lines) | set(merged_points)):
                continue
            comp_ori = serialize_to_ori(comp)
            c_status, c_res = run_origami_query(comp_ori)
            if c_status != HTTPStatus.OK or not c_res.get("valid"):
                c_res["ori"] = full_ori
                return c_status, c_res
            merged_lines.update(c_res.get("lines", {}))
            merged_points.update(c_res.get("points", {}))

        return HTTPStatus.OK, {
            "valid": True,
            "lines": merged_lines,
            "points": merged_points,
            "ori": full_ori,
        }

    # Full revalidation (undo/redo/delete/preset/batch split): solve per connected component
    for comp in partition_connected_components(declarations):
        comp_ori = serialize_to_ori(comp)
        c_status, c_res = run_origami_query(comp_ori)
        if c_status != HTTPStatus.OK or not c_res.get("valid"):
            c_res["ori"] = full_ori
            return c_status, c_res
        merged_lines.update(c_res.get("lines", {}))
        merged_points.update(c_res.get("points", {}))

    return HTTPStatus.OK, {
        "valid": True,
        "lines": merged_lines,
        "points": merged_points,
        "ori": full_ori,
    }


def validate_split_request(
    declarations: list[dict[str, Any]],
    split_spec: dict[str, Any],
) -> tuple[int, dict[str, Any]]:
    """
    Validate splitting a segment at a point:
      1. Symbolically verify point collinearity on the support line using Z3
         (`CONSTRUCT isColinear <point> <rootLine>`) over the minimal dependency cone.
      2. Verify using exact Z3 model coordinates that BOTH resulting sub-segments
         have strictly positive length and lie strictly inside the target segment
         and within the unit paper square [0,1]^2.
    """
    if not isinstance(split_spec, dict):
        raise ValidationError("'split' must be an object")

    target = check_ident(split_spec.get("target"), "split.target")
    point_name = check_ident(split_spec.get("point"), "split.point")
    left_name = check_ident(split_spec.get("left"), "split.left")
    right_name = check_ident(split_spec.get("right"), "split.right")
    raw_root = check_ident(split_spec.get("root_line") or target, "split.root_line")

    seg = split_spec.get("segment")
    if not isinstance(seg, dict):
        raise ValidationError("'split.segment' must be an object with x1, y1, x2, y2")

    x1 = check_float(seg.get("x1"), "split.segment.x1")
    y1 = check_float(seg.get("y1"), "split.segment.y1")
    x2 = check_float(seg.get("x2"), "split.segment.x2")
    y2 = check_float(seg.get("y2"), "split.segment.y2")

    dx, dy = x2 - x1, y2 - y1
    seg_len = math.hypot(dx, dy)
    if seg_len <= SPLIT_EPS:
        raise ValidationError("Target segment has zero length")

    full_ori = serialize_to_ori(declarations, new_split=split_spec)
    cone = extract_dependency_cone(declarations, {target, raw_root, point_name})
    cone_ori = serialize_to_ori(cone, new_split=split_spec)
    status, payload = run_origami_query(cone_ori)
    if status != HTTPStatus.OK:
        return status, payload

    if not payload.get("valid"):
        if payload.get("reason") in ("TIMEOUT", "SOLVER_ERROR"):
            payload["ori"] = full_ori
            return HTTPStatus.OK, payload
        return HTTPStatus.OK, {
            "valid": False,
            "reason": "NOT_COLINEAR",
            "message": f"Point '{point_name}' does not lie on line '{target}' (Z3 UNSAT).",
            "ori": full_ori,
        }

    points = payload.get("points", {})
    pt = points.get(point_name)
    if pt is None:
        return HTTPStatus.OK, {
            "valid": False,
            "reason": "MISSING_POINT",
            "message": f"Point '{point_name}' was not found in the validated model.",
            "ori": full_ori,
        }

    px, py = pt["x"], pt["y"]
    if not (-1e-6 <= px <= 1.0 + 1e-6 and -1e-6 <= py <= 1.0 + 1e-6):
        return HTTPStatus.OK, {
            "valid": False,
            "reason": "OUT_OF_PAPER",
            "message": f"Split point '{point_name}' ({px:.4f}, {py:.4f}) lies outside the unit square [0,1]^2.",
            "ori": full_ori,
        }

    len_left = math.hypot(px - x1, py - y1)
    len_right = math.hypot(x2 - px, y2 - py)
    t = ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)

    if len_left <= SPLIT_EPS or len_right <= SPLIT_EPS:
        return HTTPStatus.OK, {
            "valid": False,
            "reason": "DEGENERATE_SPLIT",
            "message": (
                f"Point '{point_name}' coincides with an endpoint of '{target}'; "
                "both resulting segments must have positive length."
            ),
            "ori": full_ori,
        }

    if not (SPLIT_EPS < t < 1.0 - SPLIT_EPS):
        return HTTPStatus.OK, {
            "valid": False,
            "reason": "OUTSIDE_SEGMENT",
            "message": (
                f"Point '{point_name}' is collinear with '{target}' but lies outside "
                "the active segment bounds."
            ),
            "ori": full_ori,
        }

    # Merge any other independent components from cache so response includes complete lines/points
    merged_lines = dict(payload.get("lines", {}))
    merged_points = dict(DEFAULT_CORNERS)
    merged_points.update(points)
    for comp in partition_connected_components(declarations):
        comp_defs = set()
        for d in comp:
            defs, _ = _decl_symbols(d)
            comp_defs |= defs
        if comp_defs and comp_defs.issubset(set(merged_lines) | set(merged_points)):
            continue
        c_status, c_res = run_origami_query(serialize_to_ori(comp))
        if c_status == HTTPStatus.OK and c_res.get("valid"):
            merged_lines.update(c_res.get("lines", {}))
            merged_points.update(c_res.get("points", {}))

    return HTTPStatus.OK, {
        "valid": True,
        "lines": merged_lines,
        "points": merged_points,
        "segments": {
            "left": {"name": left_name, "x1": x1, "y1": y1, "x2": px, "y2": py},
            "right": {"name": right_name, "x1": px, "y1": py, "x2": x2, "y2": y2},
        },
        "ori": full_ori,
    }


def run_cpp_solver(
    in_text: str,
    *,
    mode: str = "global",
    engine: str = "cegar",
    learn: bool = True,
    encoding: str = "int",
    extend: bool = False,
    max_iters: int = 64,
    timeout_sec: float = 30.0,
) -> tuple[int, dict[str, Any]]:
    """
    Invoke the C++ solver (`bin/main --solve-json`) on a temporary .in file and
    return its structured JSON response enriched with SVG-ready `assignments`.
    """
    if not isinstance(in_text, str) or not in_text.strip():
        raise ValidationError("'in_text' must be a non-empty .in crease pattern string")
    if mode not in ("global", "mv"):
        raise ValidationError(f"Invalid solver mode: {mode!r} (expected 'global' or 'mv')")
    if engine not in ("cegar", "mono"):
        raise ValidationError(f"Invalid solver engine: {engine!r} (expected 'cegar' or 'mono')")
    if not isinstance(learn, bool):
        raise ValidationError("'learn' must be a boolean")
    if encoding not in ("int", "real", "real_sym"):
        raise ValidationError(
            f"Invalid monolithic encoding: {encoding!r} (expected 'int', 'real', or 'real_sym')"
        )
    if not isinstance(extend, bool):
        raise ValidationError("'extend' must be a boolean")
    max_iters = check_int(max_iters, "max_iters", min_value=0)
    if max_iters > 1000:
        raise ValidationError("'max_iters' must be <= 1000")

    solver_bin = resolve_solver_binary()
    if not solver_bin.is_file() or not os.access(solver_bin, os.X_OK):
        return HTTPStatus.SERVICE_UNAVAILABLE, {
            "ok": False,
            "status": "MISSING_SOLVER",
            "message": f"C++ solver binary not found at {solver_bin}. Build it with: make",
        }

    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", suffix=".in", prefix="origami_solve_", delete=False, encoding="utf-8"
        ) as fh:
            fh.write(in_text)
            tmp_path = fh.name

        cmd = [
            str(solver_bin),
            "--solve-json",
            tmp_path,
            "--mode",
            mode,
            "--engine",
            engine,
            "--max-iters",
            str(max_iters),
        ]
        if engine == "cegar" and not learn:
            cmd.append("--no-learn")
        if extend:
            cmd.append("--extend")

        run_env = os.environ.copy()
        if engine == "mono":
            run_env["GFP_ENCODING"] = encoding

        proc = subprocess.run(
            cmd,
            cwd=str(REPO_ROOT),
            env=run_env,
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return HTTPStatus.OK, {
            "ok": False,
            "mode": mode,
            "status": "TIMEOUT",
            "message": f"C++ solver timed out after {timeout_sec:.0f}s.",
        }
    except OSError as exc:
        return HTTPStatus.INTERNAL_SERVER_ERROR, {
            "ok": False,
            "mode": mode,
            "status": "EXEC_ERROR",
            "message": f"Failed to execute C++ solver: {exc}",
        }
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    raw_out = proc.stdout.strip()
    try:
        payload = json.loads(raw_out)
    except json.JSONDecodeError as exc:
        return HTTPStatus.INTERNAL_SERVER_ERROR, {
            "ok": False,
            "mode": mode,
            "status": "PARSE_ERROR",
            "message": f"Failed to parse C++ solver JSON output: {exc}",
            "stderr": proc.stderr.strip(),
        }

    if not isinstance(payload, dict):
        return HTTPStatus.INTERNAL_SERVER_ERROR, {
            "ok": False,
            "mode": mode,
            "status": "PARSE_ERROR",
            "message": "C++ solver did not return a JSON object",
        }

    # Build coordinate-resolved `assignments` list for direct SVG rendering
    # while keeping the full raw payload (points, creases, faces, isometry,
    # folded, overlaps, cycle_faces, cycle_creases) intact for future 3D use.
    pts = payload.get("points") or []
    creases = payload.get("creases") or []
    cycle_set = set(payload.get("cycle_creases") or [])
    assignments: list[dict[str, Any]] = []
    for c in creases:
        u = c.get("u")
        v = c.get("v")
        if (
            isinstance(u, int)
            and isinstance(v, int)
            and 0 <= u < len(pts)
            and 0 <= v < len(pts)
        ):
            assignments.append(
                {
                    "id": c.get("id"),
                    "u": u,
                    "v": v,
                    "x1": pts[u][0],
                    "y1": pts[u][1],
                    "x2": pts[v][0],
                    "y2": pts[v][1],
                    "type": c.get("type", "U"),
                    "conflict": c.get("id") in cycle_set,
                }
            )
    payload["assignments"] = assignments
    payload.setdefault("engine", engine)
    payload["learn"] = learn
    payload["encoding"] = encoding
    return HTTPStatus.OK, payload


def _load_print3d_module() -> Any:
    """Lazily load scripts/print3d.py as a Python module without duplicating geometry code."""
    global _PRINT3D_MOD
    if _PRINT3D_MOD is not None:
        return _PRINT3D_MOD
    if not PRINT3D_SCRIPT.is_file():
        return None
    spec = importlib.util.spec_from_file_location("origami_print3d", PRINT3D_SCRIPT)
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    _PRINT3D_MOD = mod
    return mod


def _load_fold3d_module() -> Any:
    """Lazily load scripts/fold3d.py as a Python module."""
    global _FOLD3D_MOD
    if _FOLD3D_MOD is not None:
        return _FOLD3D_MOD
    if not FOLD3D_SCRIPT.is_file():
        return None
    spec = importlib.util.spec_from_file_location("origami_fold3d", FOLD3D_SCRIPT)
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    _FOLD3D_MOD = mod
    return mod


def _check_positive_float(value: Any, label: str, *, max_value: float = 1000.0) -> float:
    val = check_float(value, label)
    if val <= 0.0 or val > max_value:
        raise ValidationError(f"Expected {label} in (0, {max_value}], got {val}")
    return val


def _check_nonneg_float(value: Any, label: str, *, max_value: float = 100.0) -> float:
    val = check_float(value, label)
    if val < 0.0 or val > max_value:
        raise ValidationError(f"Expected {label} in [0, {max_value}], got {val}")
    return val


def _check_bool(value: Any, label: str) -> bool:
    if not isinstance(value, bool):
        raise ValidationError(f"Expected boolean for {label}: {value!r}")
    return value


def generate_3d_mesh(body: dict[str, Any]) -> tuple[bytes, str, str, dict[str, Any]]:
    """
    Convert a solved `.fold.json` payload into a 3D-printable STL (binary/ASCII)
    or OBJ mesh using scripts/print3d.py.
    """
    mod = _load_print3d_module()
    if mod is None:
        raise RuntimeError(f"3D print module not found at {PRINT3D_SCRIPT}")

    fold_json = body.get("fold_json")
    if not isinstance(fold_json, dict):
        raise ValidationError("'fold_json' must be a JSON object produced by /api/solve")

    mode = body.get("mode", "folded")
    if mode not in ("folded", "plate", "fold3d"):
        raise ValidationError(
            f"Invalid 3D mode: {mode!r} (expected 'folded', 'plate', or 'fold3d')"
        )

    fmt = body.get("format", body.get("fmt", "binary"))
    if fmt not in ("binary", "ascii", "obj"):
        raise ValidationError(f"Invalid 3D format: {fmt!r} (expected 'binary', 'ascii', or 'obj')")

    size = _check_positive_float(body.get("size", 100.0), "size", max_value=1000.0)
    allow_unfoldable = _check_bool(body.get("allow_unfoldable", False), "allow_unfoldable")

    if mode == "folded":
        if not fold_json.get("foldable", False) and not allow_unfoldable:
            msg = fold_json.get("message", "pattern is not globally flat-foldable")
            raise ValidationError(
                f"Cannot export folded 3D relief when foldable=false ({msg}). "
                "Switch to 'Crease Plate' mode or set allow_unfoldable=true."
            )
        faces = fold_json.get("faces")
        if not isinstance(faces, list) or not faces:
            raise ValidationError("fold_json has no 'faces' data required for 'folded' mode")

        layer_thickness = _check_positive_float(
            body.get("layer_thickness", 0.4), "layer_thickness", max_value=50.0
        )
        layer_gap = _check_nonneg_float(body.get("layer_gap", 0.0), "layer_gap", max_value=50.0)
        connect_hinges = _check_bool(body.get("connect_hinges", True), "connect_hinges")
        hinge_width = _check_nonneg_float(
            body.get("hinge_width", 0.8), "hinge_width", max_value=50.0
        )

        try:
            triangles, stats = mod.build_folded_mesh(
                fold_json,
                target_size=size,
                layer_thickness=layer_thickness,
                layer_gap=layer_gap,
                connect_hinges=connect_hinges,
                hinge_width=hinge_width,
            )
        except ValueError as exc:
            raise ValidationError(str(exc)) from exc
    elif mode == "fold3d":
        fold3d_mod = _load_fold3d_module()
        if fold3d_mod is None:
            raise RuntimeError(f"3D fold module not found at {FOLD3D_SCRIPT}")

        faces = fold_json.get("faces")
        if not isinstance(faces, list) or not faces:
            raise ValidationError("fold_json has no 'faces' data required for 'fold3d' mode")

        curl_raw = body.get("curl")
        curl_deg: float | None = None
        if curl_raw is not None and curl_raw != "":
            curl_deg = _check_nonneg_float(curl_raw, "curl", max_value=180.0)

        angles_raw = body.get("angles")
        angles_by_id: dict[int, float] = {}
        if isinstance(angles_raw, str) and angles_raw.strip():
            try:
                angles_by_id = fold3d_mod.parse_angles_spec(angles_raw)
            except ValueError as exc:
                raise ValidationError(str(exc)) from exc
        elif isinstance(angles_raw, dict):
            for k, v in angles_raw.items():
                try:
                    cid = int(k)
                except (TypeError, ValueError) as exc:
                    raise ValidationError(f"Invalid crease id in angles: {k!r}") from exc
                angles_by_id[cid] = _check_nonneg_float(v, f"angles[{cid}]", max_value=180.0)
        elif angles_raw is not None and angles_raw != "":
            raise ValidationError("'angles' must be a string ('id:deg,...') or object")

        try:
            triangles, stats = fold3d_mod.build_fold3d_mesh(
                fold_json,
                angles_by_id=angles_by_id,
                curl_deg=curl_deg,
                target_size=size,
            )
        except ValueError as exc:
            raise ValidationError(str(exc)) from exc
        stats["mode"] = "fold3d"
    else:
        points = fold_json.get("points")
        if not isinstance(points, list) or len(points) < 3:
            raise ValidationError("fold_json has insufficient 'points' for 'plate' mode")

        base_thickness = _check_positive_float(
            body.get("base_thickness", 2.0), "base_thickness", max_value=50.0
        )
        crease_width = _check_positive_float(
            body.get("crease_width", 1.2), "crease_width", max_value=50.0
        )
        mountain_height = _check_nonneg_float(
            body.get("mountain_height", 1.2), "mountain_height", max_value=50.0
        )
        valley_height = _check_nonneg_float(
            body.get("valley_height", 0.6), "valley_height", max_value=50.0
        )

        try:
            triangles, stats = mod.build_plate_mesh(
                fold_json,
                target_size=size,
                base_thickness=base_thickness,
                crease_width=crease_width,
                mountain_height=mountain_height,
                valley_height=valley_height,
            )
        except ValueError as exc:
            raise ValidationError(str(exc)) from exc

    ext = "obj" if fmt == "obj" else "stl"
    content_type = "application/octet-stream" if fmt == "binary" else "text/plain; charset=utf-8"
    filename = f"origami_{mode}.{ext}"
    graph_name = str(fold_json.get("graph", "origami"))

    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", suffix=f".{ext}", prefix="origami_3d_", delete=False
        ) as fh:
            tmp_path = Path(fh.name)

        if fmt == "binary":
            mod.write_stl_binary(tmp_path, triangles, header_text=f"Origami {graph_name} ({mode})")
        elif fmt == "ascii":
            mod.write_stl_ascii(tmp_path, triangles, solid_name=f"{graph_name}_{mode}")
        else:
            mod.write_obj(tmp_path, triangles, object_name=f"{graph_name}_{mode}")

        raw_bytes = tmp_path.read_bytes()
    finally:
        if tmp_path is not None:
            try:
                tmp_path.unlink()
            except OSError:
                pass

    stats["format"] = fmt
    return raw_bytes, content_type, filename, stats


class OrigamiEditorHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=str(EDITOR_DIR), **kwargs)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_json_body(self) -> dict[str, Any]:
        length_header = self.headers.get("Content-Length")
        if length_header is None:
            raise ValidationError("Missing Content-Length header")
        try:
            length = int(length_header)
        except ValueError as exc:
            raise ValidationError("Invalid Content-Length header") from exc
        if length < 0 or length > 8 * 1024 * 1024:
            raise ValidationError("Request body size out of bounds")

        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValidationError(f"Malformed JSON body: {exc}") from exc
        if not isinstance(data, dict):
            raise ValidationError("JSON body must be an object")
        return data

    def do_GET(self) -> None:
        if self.path == "/api/health":
            query_bin = resolve_query_binary()
            solver_bin = resolve_solver_binary()
            self.send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "origami_query": query_bin.is_file() and os.access(query_bin, os.X_OK),
                    "z3": shutil.which("z3") is not None,
                    "cpp_solver": solver_bin.is_file() and os.access(solver_bin, os.X_OK),
                    "solver_integrated": True,
                    "print3d": _load_print3d_module() is not None,
                    "fold3d": _load_fold3d_module() is not None,
                },
            )
            return
        if self.path.startswith("/api/test-file"):
            from urllib.parse import parse_qs, urlparse

            parsed = urlparse(self.path)
            qs = parse_qs(parsed.query)
            raw_name = (qs.get("name") or [""])[0].strip()
            if not raw_name or "/" in raw_name or "\\" in raw_name or ".." in raw_name or not raw_name.endswith(".in"):
                self.send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"ok": False, "message": f"Invalid test file name: {raw_name!r}"},
                )
                return
            tf_path = (REPO_ROOT / "test_files" / raw_name).resolve()
            tf_root = (REPO_ROOT / "test_files").resolve()
            if tf_path.parent != tf_root or not tf_path.is_file():
                self.send_json(
                    HTTPStatus.NOT_FOUND,
                    {"ok": False, "message": f"Test file not found: {raw_name}"},
                )
                return
            self.send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "name": raw_name,
                    "in_text": tf_path.read_text(encoding="utf-8"),
                },
            )
            return
        super().do_GET()

    def do_POST(self) -> None:
        if self.path == "/api/fold":
            try:
                body = self.read_json_body()
                declarations = body.get("declarations", [])
                new_fold = body.get("fold")
                status, payload = evaluate_construction(declarations, new_fold=new_fold)
            except ValidationError as exc:
                self.send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"valid": False, "reason": "BAD_REQUEST", "message": str(exc)},
                )
                return

            self.send_json(status, payload)
            return

        if self.path == "/api/split":
            try:
                body = self.read_json_body()
                declarations = body.get("declarations", [])
                split_spec = body.get("split")
                status, payload = validate_split_request(declarations, split_spec)
            except ValidationError as exc:
                self.send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"valid": False, "reason": "BAD_REQUEST", "message": str(exc)},
                )
                return

            self.send_json(status, payload)
            return

        if self.path == "/api/solve":
            try:
                body = self.read_json_body()
                in_text = body.get("in_text", "")
                mode = body.get("mode", "global")
                engine = body.get("engine", "cegar")
                learn = body.get("learn", True)
                encoding = body.get("encoding", "int")
                extend = body.get("extend", False)
                max_iters = body.get("max_iters", 64)
                status, payload = run_cpp_solver(
                    in_text,
                    mode=mode,
                    engine=engine,
                    learn=learn,
                    encoding=encoding,
                    extend=extend,
                    max_iters=max_iters,
                )
            except ValidationError as exc:
                self.send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"ok": False, "status": "BAD_REQUEST", "message": str(exc)},
                )
                return

            self.send_json(status, payload)
            return

        if self.path == "/api/print3d":
            try:
                body = self.read_json_body()
                raw_bytes, content_type, filename, stats = generate_3d_mesh(body)
            except ValidationError as exc:
                self.send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"ok": False, "status": "BAD_REQUEST", "message": str(exc)},
                )
                return
            except RuntimeError as exc:
                self.send_json(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    {"ok": False, "status": "MISSING_PRINT3D", "message": str(exc)},
                )
                return

            bbox_str = (
                f"{stats['size_x_mm']:.2f}x{stats['size_y_mm']:.2f}x{stats['size_z_mm']:.2f}mm"
            )
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
            self.send_header("Content-Length", str(len(raw_bytes)))
            self.send_header("X-Origami-Triangles", str(stats["num_triangles"]))
            self.send_header("X-Origami-Bbox", bbox_str)
            self.send_header("X-Origami-Mode", str(stats["mode"]))
            self.send_header("X-Origami-Format", str(stats["format"]))
            if "tearing_warnings" in stats:
                self.send_header(
                    "X-Origami-Tearing-Warnings", str(stats["tearing_warnings"])
                )
            self.send_header(
                "Access-Control-Expose-Headers",
                "Content-Disposition, X-Origami-Triangles, X-Origami-Bbox",
            )
            self.end_headers()
            self.wfile.write(raw_bytes)
            return

        self.send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown endpoint: {self.path}"})


def main() -> None:
    parser = argparse.ArgumentParser(description="Visual Origami Editor server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8000, help="Bind port (default: 8000)")
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), OrigamiEditorHandler)
    print(f"Origami Editor running at http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
