#!/usr/bin/env python3
"""Generate real 3D-folded thin-shell meshes (STL / OBJ) from Origami JSON exports.

Consumes `plot/export/*.fold.json` (fields `points`, `creases[].id/u/v/type`,
`faces[].original`) and rotates each face in 3D around its incident crease axes
via Rodrigues' rotation formula, producing a thin-shell 2-manifold surface.

Pure Python 3 (standard library only). Reuses geometry and mesh I/O helpers
from `scripts/print3d.py`.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections import deque
from pathlib import Path
from typing import Sequence

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from print3d import (  # noqa: E402
    EPS,
    Point2D,
    Point3D,
    Triangle3D,
    _point_on_segment,
    compute_bbox,
    dist2d,
    ensure_ccw,
    triangulate_ear_clipping,
    write_obj,
    write_stl_ascii,
    write_stl_binary,
)

Mat3 = tuple[
    tuple[float, float, float],
    tuple[float, float, float],
    tuple[float, float, float],
]
Isometry3D = tuple[Mat3, Point3D]

IDENTITY_MAT3: Mat3 = (
    (1.0, 0.0, 0.0),
    (0.0, 1.0, 0.0),
    (0.0, 0.0, 1.0),
)
IDENTITY_ISO: Isometry3D = (IDENTITY_MAT3, (0.0, 0.0, 0.0))


# ---------------------------------------------------------------------------
# 3D rigid-body math (Rodrigues rotation & SE(3) composition)
# ---------------------------------------------------------------------------


def mat3_mul(a: Mat3, b: Mat3) -> Mat3:
    """Multiply two 3x3 matrices."""
    return tuple(
        tuple(
            a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j]
            for j in range(3)
        )
        for i in range(3)
    )  # type: ignore[return-value]


def mat3_vec(m: Mat3, v: Point3D) -> Point3D:
    """Multiply a 3x3 matrix by a 3D vector."""
    vx, vy, vz = v
    return (
        m[0][0] * vx + m[0][1] * vy + m[0][2] * vz,
        m[1][0] * vx + m[1][1] * vy + m[1][2] * vz,
        m[2][0] * vx + m[2][1] * vy + m[2][2] * vz,
    )


def rodrigues_matrix(axis: Point3D, theta_rad: float) -> Mat3:
    """Compute 3x3 rotation matrix for rotation by `theta_rad` around unit `axis`.

    R = I + sin(theta) [d]_x + (1 - cos(theta)) [d]_x^2
    """
    dx, dy, dz = axis
    c = math.cos(theta_rad)
    s = math.sin(theta_rad)
    omc = 1.0 - c

    # [d]_x = [[0, -dz, dy], [dz, 0, -dx], [-dy, dx, 0]]
    # [d]_x^2 = [[-(dy^2+dz^2), dx*dy, dx*dz], [dx*dy, -(dx^2+dz^2), dy*dz], [dx*dz, dy*dz, -(dx^2+dy^2)]]
    return (
        (
            1.0 + omc * (-(dy * dy + dz * dz)),
            -s * dz + omc * (dx * dy),
            s * dy + omc * (dx * dz),
        ),
        (
            s * dz + omc * (dx * dy),
            1.0 + omc * (-(dx * dx + dz * dz)),
            -s * dx + omc * (dy * dz),
        ),
        (
            -s * dy + omc * (dx * dz),
            s * dx + omc * (dy * dz),
            1.0 + omc * (-(dx * dx + dy * dy)),
        ),
    )


def axis_rotation_isometry(
    origin: Point3D, axis: Point3D, theta_rad: float
) -> Isometry3D:
    """Build 3D isometry p -> origin + R(p - origin) = R p + (origin - R origin)."""
    r = rodrigues_matrix(axis, theta_rad)
    ra = mat3_vec(r, origin)
    t = (origin[0] - ra[0], origin[1] - ra[1], origin[2] - ra[2])
    return (r, t)


def compose_isometry(outer: Isometry3D, inner: Isometry3D) -> Isometry3D:
    """Compose two 3D isometries: (outer o inner)(p) = outer(inner(p))."""
    r_out, t_out = outer
    r_in, t_in = inner
    r = mat3_mul(r_out, r_in)
    rt = mat3_vec(r_out, t_in)
    t = (rt[0] + t_out[0], rt[1] + t_out[1], rt[2] + t_out[2])
    return (r, t)


def apply_isometry_3d(iso: Isometry3D, p: Point3D) -> Point3D:
    """Apply 3D isometry (R, t) to point p."""
    r, t = iso
    rp = mat3_vec(r, p)
    return (rp[0] + t[0], rp[1] + t[1], rp[2] + t[2])


def isometry_diff(
    iso_a: Isometry3D, iso_b: Isometry3D, sample_pts: Sequence[Point2D]
) -> tuple[float, float]:
    """Return (max_rot_diff, max_pos_diff) between two 3D isometries on a face."""
    ra, _ = iso_a
    rb, _ = iso_b
    rot_diff = max(
        abs(ra[i][j] - rb[i][j]) for i in range(3) for j in range(3)
    )
    pos_diff = 0.0
    for x, y in sample_pts:
        pa = apply_isometry_3d(iso_a, (x, y, 0.0))
        pb = apply_isometry_3d(iso_b, (x, y, 0.0))
        d = math.sqrt(
            (pa[0] - pb[0]) ** 2 + (pa[1] - pb[1]) ** 2 + (pa[2] - pb[2]) ** 2
        )
        if d > pos_diff:
            pos_diff = d
    return rot_diff, pos_diff


# ---------------------------------------------------------------------------
# Dual graph construction
# ---------------------------------------------------------------------------


def _dedup_consecutive(poly: Sequence[Point2D], tol: float) -> list[Point2D]:
    """Drop consecutive near-duplicate vertices without removing collinear ones."""
    pts: list[Point2D] = []
    for p in poly:
        pt = (float(p[0]), float(p[1]))
        if not pts or dist2d(pts[-1], pt) > tol:
            pts.append(pt)
    while len(pts) > 1 and dist2d(pts[0], pts[-1]) <= tol:
        pts.pop()
    return pts


def _face_side_for_crease(
    ccw_poly: Sequence[Point2D], pu: Point2D, pv: Point2D, tol: float
) -> str | None:
    """Determine if a CCW face is incident to directed crease u -> v, and on which side.

    For a CCW polygon, its interior lies to the LEFT of every directed boundary
    edge e0 -> e1. Therefore:
      - edge parallel to u -> v  => face is on the LEFT  ('L') of u -> v
      - edge parallel to v -> u  => face is on the RIGHT ('R') of u -> v
    Returns 'L', 'R', or None if the face does not contain the crease.
    """
    n = len(ccw_poly)
    ux = pv[0] - pu[0]
    uy = pv[1] - pu[1]
    for i in range(n):
        e0 = ccw_poly[i]
        e1 = ccw_poly[(i + 1) % n]
        if dist2d(e0, pu) <= tol and dist2d(e1, pv) <= tol:
            return "L"
        if dist2d(e0, pv) <= tol and dist2d(e1, pu) <= tol:
            return "R"
        if _point_on_segment(pu, e0, e1, tol) and _point_on_segment(pv, e0, e1, tol):
            dot = (e1[0] - e0[0]) * ux + (e1[1] - e0[1]) * uy
            if dot > EPS:
                return "L"
            if dot < -EPS:
                return "R"
    return None


def build_dual_graph(
    faces: Sequence[dict],
    points: Sequence[Point2D],
    creases: Sequence[dict],
    tol: float,
) -> list[list[tuple[int, dict, Point2D, Point2D, str]]]:
    """Build dual adjacency list over faces.

    Returns `adj` where `adj[face_idx]` is a list of tuples:
      `(neighbor_idx, crease_dict, pu, pv, child_side)`
    with `child_side in ('L', 'R')` indicating whether `neighbor_idx` is the
    geometric left ('L') or right ('R') face of directed crease `pu -> pv`.
    """
    ccw_faces = [
        ensure_ccw(_dedup_consecutive(face["original"], tol)) for face in faces
    ]
    adj: list[list[tuple[int, dict, Point2D, Point2D, str]]] = [
        [] for _ in range(len(faces))
    ]

    for crease in creases:
        u = int(crease["u"])
        v = int(crease["v"])
        if u < 0 or v < 0 or u >= len(points) or v >= len(points):
            continue
        pu = points[u]
        pv = points[v]
        if dist2d(pu, pv) <= tol:
            continue

        left_face: int | None = None
        right_face: int | None = None
        for idx, ccw in enumerate(ccw_faces):
            side = _face_side_for_crease(ccw, pu, pv, tol)
            if side == "L" and left_face is None:
                left_face = idx
            elif side == "R" and right_face is None:
                right_face = idx

        if left_face is not None and right_face is not None and left_face != right_face:
            adj[left_face].append((right_face, crease, pu, pv, "R"))
            adj[right_face].append((left_face, crease, pu, pv, "L"))

    return adj


# ---------------------------------------------------------------------------
# Angle parsing & 3D folding pipeline
# ---------------------------------------------------------------------------


def parse_angles_spec(spec: str | None) -> dict[int, float]:
    """Parse `--angles "id:deg,id:deg"` into a dict `{crease_id: magnitude_deg}`."""
    result: dict[int, float] = {}
    if not spec:
        return result
    for token in spec.split(","):
        token = token.strip()
        if not token:
            continue
        if ":" not in token:
            raise ValueError(
                f"Invalid --angles entry '{token}' (expected 'id:magnitude_deg')"
            )
        cid_str, deg_str = token.split(":", 1)
        cid = int(cid_str.strip())
        deg = float(deg_str.strip())
        result[cid] = deg
    return result


def compute_face_isometries(
    faces: Sequence[dict],
    points: Sequence[Point2D],
    creases: Sequence[dict],
    *,
    angles_by_id: dict[int, float],
    default_magnitude_deg: float,
    paper_extent: float,
) -> tuple[list[Isometry3D], int]:
    """Run BFS from face 0 to compute 3D rigid isometries for all faces.

    Returns `(isometries, tearing_warnings)`.
    """
    match_tol = max(1e-5 * paper_extent, 1e-6)
    adj = build_dual_graph(faces, points, creases, match_tol)

    n_faces = len(faces)
    isometries: list[Isometry3D | None] = [None] * n_faces
    rot_tol = 1e-4
    pos_tol = max(1e-4 * paper_extent, 1e-4)
    tearing_warnings = 0

    for root in range(n_faces):
        if isometries[root] is not None:
            continue
        isometries[root] = IDENTITY_ISO
        queue: deque[int] = deque([root])

        while queue:
            parent = queue.popleft()
            parent_iso = isometries[parent]
            assert parent_iso is not None

            for child, crease, pu, pv, child_side in adj[parent]:
                cid = int(crease["id"])
                ctype = str(crease.get("type", "M")).upper()
                mag_deg = angles_by_id.get(cid, default_magnitude_deg)

                # Physical mountain/valley convention. The child face is the one
                # reflected across the crease (its printed side flips), so for a
                # vertical crease u=(50,0) -> v=(50,100), d=(0,1,0):
                #   - Right face (x>50, child_side=='R'):
                #       M (child below) => theta = +|mag| => z < 0
                #       V (child above) => theta = -|mag| => z > 0
                #   - Left face (child_side=='L') flips sign so the fold is
                #     symmetric and invariant to crease direction u<->v.
                type_sign = -1.0 if ctype == "M" else 1.0
                side_sign = -1.0 if child_side == "R" else 1.0
                theta_rad = math.radians(type_sign * side_sign * mag_deg)

                dx = pv[0] - pu[0]
                dy = pv[1] - pu[1]
                length = math.hypot(dx, dy)
                axis: Point3D = (dx / length, dy / length, 0.0)
                origin: Point3D = (pu[0], pu[1], 0.0)

                step_iso = axis_rotation_isometry(origin, axis, theta_rad)
                cand_iso = compose_isometry(parent_iso, step_iso)

                if isometries[child] is None:
                    isometries[child] = cand_iso
                    queue.append(child)
                else:
                    sample_pts = [
                        (float(p[0]), float(p[1]))
                        for p in faces[child]["original"]
                    ]
                    rot_diff, pos_diff = isometry_diff(
                        isometries[child], cand_iso, sample_pts
                    )
                    if rot_diff > rot_tol or pos_diff > pos_tol:
                        tearing_warnings += 1
                        print(
                            f"Warning: inconsistent fold (tearing) at face {child} "
                            f"via crease {cid} (rot_diff={rot_diff:.3e}, "
                            f"pos_diff={pos_diff:.3e})",
                            file=sys.stderr,
                        )

    return [iso if iso is not None else IDENTITY_ISO for iso in isometries], tearing_warnings


def build_fold3d_mesh(
    data: dict,
    *,
    angles_by_id: dict[int, float] | None = None,
    curl_deg: float | None = None,
    target_size: float = 100.0,
) -> tuple[list[Triangle3D], dict]:
    """Build thin-shell 3D-folded triangle mesh from a `.fold.json` dictionary."""
    faces = data.get("faces", [])
    if not faces:
        raise ValueError("JSON contains no faces to fold")

    points = [(float(p[0]), float(p[1])) for p in data.get("points", [])]
    creases = data.get("creases", [])

    if points:
        p_min_x, p_min_y, p_max_x, p_max_y = compute_bbox(points)
        paper_extent = max(p_max_x - p_min_x, p_max_y - p_min_y, 1.0)
    else:
        all_orig = [
            (float(p[0]), float(p[1]))
            for face in faces
            for p in face["original"]
        ]
        p_min_x, p_min_y, p_max_x, p_max_y = compute_bbox(all_orig)
        paper_extent = max(p_max_x - p_min_x, p_max_y - p_min_y, 1.0)

    angles_map = dict(angles_by_id) if angles_by_id else {}
    if curl_deg is not None:
        default_mag = curl_deg
    elif angles_map:
        default_mag = 0.0
    else:
        # Neither --angles nor --curl: |theta| = 180 deg for all creases (flat regression).
        default_mag = 180.0

    isometries, tearing_warnings = compute_face_isometries(
        faces,
        points,
        creases,
        angles_by_id=angles_map,
        default_magnitude_deg=default_mag,
        paper_extent=paper_extent,
    )

    raw_triangles: list[Triangle3D] = []
    for face, iso in zip(faces, isometries):
        orig = [(float(p[0]), float(p[1])) for p in face["original"]]
        tris_2d = triangulate_ear_clipping(orig)
        for a, b, c in tris_2d:
            pa = apply_isometry_3d(iso, (a[0], a[1], 0.0))
            pb = apply_isometry_3d(iso, (b[0], b[1], 0.0))
            pc = apply_isometry_3d(iso, (c[0], c[1], 0.0))
            raw_triangles.append((pa, pb, pc))

    if not raw_triangles:
        raise ValueError("Triangulation produced no 3D triangles")

    all_xy = [(p[0], p[1]) for tri in raw_triangles for p in tri]
    all_z = [p[2] for tri in raw_triangles for p in tri]
    min_x, min_y, max_x, max_y = compute_bbox(all_xy)
    min_z, max_z = min(all_z), max(all_z)

    dx = max_x - min_x
    dy = max_y - min_y
    dz = max_z - min_z
    extent = max(dx, dy, dz)
    if extent <= EPS:
        raise ValueError("Degenerate 3D folded geometry (zero extent)")

    scale = target_size / extent

    def scale_pt(p: Point3D) -> Point3D:
        return (
            (p[0] - min_x) * scale,
            (p[1] - min_y) * scale,
            p[2] * scale,
        )

    triangles: list[Triangle3D] = [
        (scale_pt(a), scale_pt(b), scale_pt(c)) for a, b, c in raw_triangles
    ]

    stats = {
        "num_faces": len(faces),
        "num_creases": len(creases),
        "num_triangles": len(triangles),
        "default_angle_deg": default_mag,
        "tearing_warnings": tearing_warnings,
        "scale": scale,
        "size_x_mm": dx * scale,
        "size_y_mm": dy * scale,
        "size_z_mm": dz * scale,
        "z_min_mm": min_z * scale,
        "z_max_mm": max_z * scale,
    }
    return triangles, stats


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def default_output_path(input_path: Path, fmt: str) -> Path:
    ext = ".obj" if fmt == "obj" else ".stl"
    name = input_path.name
    if name.endswith(".fold.json"):
        stem = name[: -len(".fold.json")]
    elif name.endswith(".json"):
        stem = name[: -len(".json")]
    else:
        stem = input_path.stem
    return input_path.with_name(f"{stem}_fold3d{ext}")


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Fold an Origami-Point-Flat-Folding-SAT exported JSON in real 3D "
            "(Rodrigues rotations around crease axes) and write a thin-shell STL/OBJ."
        )
    )
    parser.add_argument(
        "input",
        type=Path,
        help="Path to the exported .fold.json file (e.g. plot/export/g.fold.json)",
    )
    parser.add_argument(
        "--angles",
        type=str,
        default=None,
        help='Per-crease angle magnitudes in degrees: "id:deg,id:deg" (sign comes from M/V)',
    )
    parser.add_argument(
        "--curl",
        type=float,
        default=None,
        help="Uniform angle magnitude in degrees for all creases (sign comes from M/V)",
    )
    parser.add_argument(
        "--size",
        type=float,
        default=100.0,
        help="Target maximum 3D dimension in mm (default: 100.0)",
    )
    parser.add_argument(
        "--format",
        dest="fmt",
        choices=("binary", "ascii", "obj"),
        default="binary",
        help="Output format: 'binary' STL (default), 'ascii' STL, or 'obj'",
    )
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        default=None,
        help="Output mesh path (default: alongside input with _fold3d.stl/.obj)",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)

    if args.size <= 0.0:
        print("Error: --size must be positive", file=sys.stderr)
        return 2

    if not args.input.is_file():
        print(f"Error: input file not found: {args.input}", file=sys.stderr)
        return 2

    try:
        angles_by_id = parse_angles_spec(args.angles)
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2

    with args.input.open("r", encoding="utf-8") as f:
        data = json.load(f)

    triangles, stats = build_fold3d_mesh(
        data,
        angles_by_id=angles_by_id,
        curl_deg=args.curl,
        target_size=args.size,
    )

    out_path = args.output or default_output_path(args.input, args.fmt)
    graph_name = str(data.get("graph", args.input.stem))

    if args.fmt == "binary":
        write_stl_binary(
            out_path, triangles, header_text=f"Origami {graph_name} (fold3d)"
        )
    elif args.fmt == "ascii":
        write_stl_ascii(out_path, triangles, solid_name=f"{graph_name}_fold3d")
    else:
        write_obj(out_path, triangles, object_name=f"{graph_name}_fold3d")

    print(
        f"Wrote {out_path} ({args.fmt}, fold3d): "
        f"{stats['num_triangles']} triangles, "
        f"bbox={stats['size_x_mm']:.2f} x {stats['size_y_mm']:.2f} x {stats['size_z_mm']:.2f} mm "
        f"(z=[{stats['z_min_mm']:.2f}, {stats['z_max_mm']:.2f}])"
    )
    print(
        f"  faces={stats['num_faces']}, creases={stats['num_creases']}, "
        f"default_angle={stats['default_angle_deg']:.1f} deg, "
        f"tearing_warnings={stats['tearing_warnings']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
