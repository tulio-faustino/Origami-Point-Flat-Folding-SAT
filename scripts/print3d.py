#!/usr/bin/env python3
"""Generate 3D-printable meshes (STL / OBJ) from Origami-Point-Flat-Folding-SAT JSON exports.

Consumes the JSON produced by the solver console command `export <name>`
(default location: `plot/export/<name>.fold.json`) and generates either:

  - `folded` (Option A, default): layered relief of the flat-folded state.
    Each face is triangulated (ear clipping, supports non-convex polygons) and
    extruded at `z = layer * (layer_thickness + layer_gap)`. Optionally connects
    adjacent faces along their shared folded creases (`--connect-hinges`) so
    the printed stack forms a single connected solid.

  - `plate` (Option B): flat base plate cut to the paper contour
    (`points[:num_corners]`) with raised tactile ridges for Mountain (`M`) and
    Valley (`V`) creases at distinct heights.

Pure Python 3 (standard library only).
"""

from __future__ import annotations

import argparse
import json
import math
import struct
import sys
from pathlib import Path
from typing import Iterable, Sequence

Point2D = tuple[float, float]
Point3D = tuple[float, float, float]
Triangle3D = tuple[Point3D, Point3D, Point3D]

EPS = 1e-9


# ---------------------------------------------------------------------------
# 2D geometry helpers
# ---------------------------------------------------------------------------


def cross2d(o: Point2D, a: Point2D, b: Point2D) -> float:
    """2D cross product (a - o) x (b - o)."""
    return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])


def dist2d(a: Point2D, b: Point2D) -> float:
    return math.hypot(a[0] - b[0], a[1] - b[1])


def signed_area(poly: Sequence[Point2D]) -> float:
    """Signed area of a simple 2D polygon (> 0 for CCW, < 0 for CW)."""
    n = len(poly)
    if n < 3:
        return 0.0
    acc = 0.0
    for i in range(n):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % n]
        acc += x1 * y2 - x2 * y1
    return 0.5 * acc


def clean_polygon(poly: Sequence[Point2D], tol: float = 1e-6) -> list[Point2D]:
    """Remove consecutive duplicate and nearly-collinear vertices.

    Vertex coordinates coming from `extend`/`intersections` can carry ~1e-8
    numerical noise; cleaning avoids degenerate zero-area triangles.
    """
    if not poly:
        return []

    # 1. Drop consecutive near-duplicates (including wrap-around).
    dedup: list[Point2D] = []
    for p in poly:
        pt = (float(p[0]), float(p[1]))
        if not dedup or dist2d(dedup[-1], pt) > tol:
            dedup.append(pt)
    while len(dedup) > 1 and dist2d(dedup[0], dedup[-1]) <= tol:
        dedup.pop()

    if len(dedup) < 3:
        return dedup

    # 2. Iteratively drop vertices that are collinear with their neighbors.
    pts = dedup
    changed = True
    while changed and len(pts) >= 3:
        changed = False
        nxt: list[Point2D] = []
        n = len(pts)
        for i in range(n):
            a = pts[(i - 1) % n]
            b = pts[i]
            c = pts[(i + 1) % n]
            seg_len = dist2d(a, c)
            area2 = abs(cross2d(a, b, c))
            # Perpendicular distance of b from line a-c <= tol (or a == c).
            if seg_len <= tol or (area2 / seg_len) <= tol:
                changed = True
                continue
            nxt.append(b)
        pts = nxt

    return pts


def ensure_ccw(poly: Sequence[Point2D]) -> list[Point2D]:
    """Return polygon vertices ordered counter-clockwise."""
    pts = list(poly)
    if signed_area(pts) < 0.0:
        pts.reverse()
    return pts


def point_in_triangle_2d(
    p: Point2D, a: Point2D, b: Point2D, c: Point2D, eps: float = 1e-12
) -> bool:
    """Inclusive point-in-triangle test for a CCW triangle (a, b, c)."""
    c1 = cross2d(a, b, p)
    c2 = cross2d(b, c, p)
    c3 = cross2d(c, a, p)
    return c1 >= -eps and c2 >= -eps and c3 >= -eps


def triangulate_ear_clipping(poly: Sequence[Point2D]) -> list[tuple[Point2D, Point2D, Point2D]]:
    """Triangulate a simple (possibly non-convex) 2D polygon via ear clipping.

    Returns a list of CCW 2D triangles `(a, b, c)`.
    """
    pts = ensure_ccw(clean_polygon(poly))
    n = len(pts)
    if n < 3:
        return []
    if n == 3:
        return [(pts[0], pts[1], pts[2])]

    indices = list(range(n))
    triangles: list[tuple[Point2D, Point2D, Point2D]] = []

    # Guard against numerical edge cases by relaxing tolerance if needed.
    max_iters = n * n + 10
    iters = 0
    while len(indices) > 3 and iters < max_iters:
        iters += 1
        m = len(indices)
        ear_found = False
        for k in range(m):
            i_prev = indices[(k - 1) % m]
            i_curr = indices[k]
            i_next = indices[(k + 1) % m]
            a, b, c = pts[i_prev], pts[i_curr], pts[i_next]

            # Must be a convex vertex (strictly CCW turn).
            if cross2d(a, b, c) <= 1e-12:
                continue

            # No other remaining vertex may lie inside or on the triangle.
            contains_other = False
            for j in indices:
                if j in (i_prev, i_curr, i_next):
                    continue
                if point_in_triangle_2d(pts[j], a, b, c):
                    contains_other = True
                    break

            if not contains_other:
                triangles.append((a, b, c))
                indices.pop(k)
                ear_found = True
                break

        if not ear_found:
            # Fallback for near-degenerate sliver ears: pick the sharpest convex ear
            # (largest positive cross product) and clip it.
            best_k = -1
            best_cross = -1.0
            for k in range(m):
                a = pts[indices[(k - 1) % m]]
                b = pts[indices[k]]
                c = pts[indices[(k + 1) % m]]
                cr = cross2d(a, b, c)
                if cr > best_cross:
                    best_cross = cr
                    best_k = k
            if best_k < 0 or best_cross <= 0.0:
                break
            a = pts[indices[(best_k - 1) % m]]
            b = pts[indices[best_k]]
            c = pts[indices[(best_k + 1) % m]]
            triangles.append((a, b, c))
            indices.pop(best_k)

    if len(indices) == 3:
        a, b, c = pts[indices[0]], pts[indices[1]], pts[indices[2]]
        if cross2d(a, b, c) > 1e-12:
            triangles.append((a, b, c))

    return triangles


# ---------------------------------------------------------------------------
# 3D prism / mesh builders
# ---------------------------------------------------------------------------


def triangle_normal(tri: Triangle3D) -> Point3D:
    """Compute unit outward normal for a 3D triangle (right-hand rule)."""
    (x0, y0, z0), (x1, y1, z1), (x2, y2, z2) = tri
    ux, uy, uz = x1 - x0, y1 - y0, z1 - z0
    vx, vy, vz = x2 - x0, y2 - y0, z2 - z0
    nx = uy * vz - uz * vy
    ny = uz * vx - ux * vz
    nz = ux * vy - uy * vx
    length = math.sqrt(nx * nx + ny * ny + nz * nz)
    if length <= 1e-15:
        return (0.0, 0.0, 0.0)
    return (nx / length, ny / length, nz / length)


def extrude_polygon(
    poly: Sequence[Point2D], z0: float, z1: float
) -> list[Triangle3D]:
    """Extrude a simple 2D polygon from z0 to z1 as a watertight 3D prism.

    All emitted triangles have outward-pointing normals (CCW when viewed from outside).
    """
    if z1 <= z0:
        raise ValueError(f"z1 ({z1}) must be greater than z0 ({z0})")

    ccw = ensure_ccw(clean_polygon(poly))
    if len(ccw) < 3:
        return []

    tris_2d = triangulate_ear_clipping(ccw)
    if not tris_2d:
        return []

    mesh: list[Triangle3D] = []

    # Top cap (z = z1, CCW -> normal +Z)
    for a, b, c in tris_2d:
        mesh.append(((a[0], a[1], z1), (b[0], b[1], z1), (c[0], c[1], z1)))

    # Bottom cap (z = z0, CW -> normal -Z)
    for a, b, c in tris_2d:
        mesh.append(((a[0], a[1], z0), (c[0], c[1], z0), (b[0], b[1], z0)))

    # Side walls (for CCW boundary edge p0 -> p1, outward normal is (dy, -dx, 0))
    n = len(ccw)
    for i in range(n):
        p0 = ccw[i]
        p1 = ccw[(i + 1) % n]
        if dist2d(p0, p1) <= EPS:
            continue
        b0 = (p0[0], p0[1], z0)
        b1 = (p1[0], p1[1], z0)
        t0 = (p0[0], p0[1], z1)
        t1 = (p1[0], p1[1], z1)
        mesh.append((b0, b1, t1))
        mesh.append((b0, t1, t0))

    return mesh


def segment_bar_polygon(a: Point2D, b: Point2D, width: float) -> list[Point2D]:
    """Build a 2D rectangular bar centered on segment a-b with given width."""
    dx = b[0] - a[0]
    dy = b[1] - a[1]
    length = math.hypot(dx, dy)
    if length <= EPS or width <= 0.0:
        return []
    # Unit perpendicular vector
    px = -dy / length * (width * 0.5)
    py = dx / length * (width * 0.5)
    return [
        (a[0] - px, a[1] - py),
        (b[0] - px, b[1] - py),
        (b[0] + px, b[1] + py),
        (a[0] + px, a[1] + py),
    ]


def _point_in_polygon(pt: Point2D, poly: Sequence[Point2D]) -> bool:
    """Ray-casting point-in-polygon test for a simple 2D polygon."""
    x, y = pt
    inside = False
    n = len(poly)
    if n < 3:
        return False
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if (yi > y) != (yj > y):
            x_int = (xj - xi) * (y - yi) / (yj - yi) + xi
            if x < x_int:
                inside = not inside
        j = i
    return inside


def _face_side_of_segment(poly: Sequence[Point2D], a: Point2D, b: Point2D) -> int:
    """Determine which side of directed segment a -> b a folded face lies on.

    Returns +1 for the left side (`n_L = (-dy/L, dx/L)`), -1 for the right side,
    or 0 if degenerate.
    """
    dx = b[0] - a[0]
    dy = b[1] - a[1]
    length = math.hypot(dx, dy)
    if length <= EPS or len(poly) < 3:
        return 0
    nx = -dy / length
    ny = dx / length
    mx = 0.5 * (a[0] + b[0])
    my = 0.5 * (a[1] + b[1])

    for frac in (1e-3, 1e-2, 5e-2, 1e-4):
        step = length * frac
        in_left = _point_in_polygon((mx + step * nx, my + step * ny), poly)
        in_right = _point_in_polygon((mx - step * nx, my - step * ny), poly)
        if in_left and not in_right:
            return 1
        if in_right and not in_left:
            return -1

    # Fallback: average signed offset of polygon vertices relative to a -> b.
    total = sum((p[0] - a[0]) * nx + (p[1] - a[1]) * ny for p in poly)
    if total > EPS:
        return 1
    if total < -EPS:
        return -1
    return 0


def extrude_fold_bend(
    sa: Point2D,
    sb: Point2D,
    n_out: Point2D,
    z_lo0: float,
    z_lo1: float,
    z_hi0: float,
    z_hi1: float,
    segments: int = 10,
) -> list[Triangle3D]:
    """Build a watertight semicircular 180-degree paper fold bend along segment sa-sb.

    The bend wraps strictly outward in direction `n_out` (away from the folded
    faces), connecting the lower face slab `[z_lo0, z_lo1]` to the upper face
    slab `[z_hi0, z_hi1]`. When `z_hi0 > z_lo1` (non-adjacent layers or positive
    layer gap), the cross-section is a hollow C-arch that cleanly wraps around
    any sandwiched layers without intersecting them. When `z_hi0 <= z_lo1`, it
    forms a solid D-shaped semicircular spine flush with both slabs.
    """
    dx = sb[0] - sa[0]
    dy = sb[1] - sa[1]
    length = math.hypot(dx, dy)
    n_mag = math.hypot(n_out[0], n_out[1])
    if length <= EPS or n_mag <= EPS or z_hi1 <= z_lo0 + EPS:
        return []

    eu_x = n_out[0] / n_mag
    eu_y = n_out[1] / n_mag
    # Right-handed frame: e_u = (eu_x, eu_y, 0), e_v = (0, 0, 1), e_w = e_u x e_v = (eu_y, -eu_x, 0)
    ew_x = eu_y
    ew_y = -eu_x
    if dx * ew_x + dy * ew_y >= 0.0:
        p_start, p_end = sa, sb
    else:
        p_start, p_end = sb, sa

    n_seg = max(4, int(segments))
    z_c = 0.5 * (z_lo0 + z_hi1)
    r_out = 0.5 * (z_hi1 - z_lo0)
    r_in = max(0.0, 0.5 * (z_hi0 - z_lo1))

    outer: list[Point2D] = []
    for k in range(n_seg + 1):
        if k == 0:
            outer.append((0.0, z_lo0))
        elif k == n_seg:
            outer.append((0.0, z_hi1))
        else:
            theta = -0.5 * math.pi + math.pi * (k / n_seg)
            outer.append((r_out * math.cos(theta), z_c + r_out * math.sin(theta)))

    cap_tris: list[tuple[Point2D, Point2D, Point2D]] = []
    boundary: list[Point2D] = []

    if r_in > 1e-6:
        inner: list[Point2D] = []
        for k in range(n_seg + 1):
            if k == 0:
                inner.append((0.0, z_lo1))
            elif k == n_seg:
                inner.append((0.0, z_hi0))
            else:
                theta = -0.5 * math.pi + math.pi * (k / n_seg)
                inner.append((r_in * math.cos(theta), z_c + r_in * math.sin(theta)))

        # CCW boundary: outer[0..n_seg], then inner[n_seg..0]
        boundary = outer + list(reversed(inner))
        for k in range(n_seg):
            a, b, c, d = outer[k], outer[k + 1], inner[k + 1], inner[k]
            cap_tris.append((a, b, c))
            cap_tris.append((a, c, d))
    else:
        center = (0.0, 0.5 * (z_lo1 + z_hi0))
        boundary = outer + [center]
        for k in range(n_seg):
            cap_tris.append((outer[k], outer[k + 1], center))

    def to_start(uv: Point2D) -> Point3D:
        return (p_start[0] + uv[0] * eu_x, p_start[1] + uv[0] * eu_y, uv[1])

    def to_end(uv: Point2D) -> Point3D:
        return (p_end[0] + uv[0] * eu_x, p_end[1] + uv[0] * eu_y, uv[1])

    mesh: list[Triangle3D] = []
    # End cap at p_end (normal +e_w)
    for a, b, c in cap_tris:
        mesh.append((to_end(a), to_end(b), to_end(c)))
    # Start cap at p_start (normal -e_w)
    for a, b, c in cap_tris:
        mesh.append((to_start(a), to_start(c), to_start(b)))

    # Extruded side walls along CCW boundary (outward normal in (e_u, e_v) plane)
    m = len(boundary)
    for i in range(m):
        q0 = boundary[i]
        q1 = boundary[(i + 1) % m]
        if dist2d(q0, q1) <= EPS:
            continue
        s0 = to_start(q0)
        s1 = to_start(q1)
        e1 = to_end(q1)
        e0 = to_end(q0)
        mesh.append((s0, s1, e1))
        mesh.append((s0, e1, e0))

    return mesh


# ---------------------------------------------------------------------------
# Coordinate transforms & crease matching
# ---------------------------------------------------------------------------


def compute_bbox(points: Iterable[Point2D]) -> tuple[float, float, float, float]:
    xs: list[float] = []
    ys: list[float] = []
    for x, y in points:
        xs.append(float(x))
        ys.append(float(y))
    if not xs:
        raise ValueError("Cannot compute bounding box of empty point set")
    return min(xs), min(ys), max(xs), max(ys)


def apply_transform(
    poly: Sequence[Point2D], min_x: float, min_y: float, scale: float
) -> list[Point2D]:
    return [((float(x) - min_x) * scale, (float(y) - min_y) * scale) for x, y in poly]


def apply_isometry(iso: Sequence[float], pt: Point2D) -> Point2D:
    m00, m01, m10, m11, tx, ty = iso
    x, y = pt
    return (m00 * x + m01 * y + tx, m10 * x + m11 * y + ty)


def _point_on_segment(p: Point2D, a: Point2D, b: Point2D, tol: float) -> bool:
    ab = dist2d(a, b)
    if ab <= tol:
        return dist2d(p, a) <= tol
    if abs(cross2d(a, b, p)) / ab > tol:
        return False
    dot = (p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])
    return -tol * ab <= dot <= ab * ab + tol * ab


def _find_crease_matches(
    faces: Sequence[dict],
    points: Sequence[Point2D],
    creases: Sequence[dict],
    tol: float,
) -> list[tuple[int, int, Point2D, Point2D]]:
    """Find pairs of faces sharing a crease in `original` coordinates.

    Returns tuples `(face_idx_a, face_idx_b, folded_p0, folded_p1)` where
    `folded_p0, folded_p1` are the endpoints of the shared crease mapped into
    the folded plane.
    """
    matches: list[tuple[int, int, Point2D, Point2D]] = []
    for crease in creases:
        u = int(crease["u"])
        v = int(crease["v"])
        if u < 0 or v < 0 or u >= len(points) or v >= len(points):
            continue
        pu = (float(points[u][0]), float(points[u][1]))
        pv = (float(points[v][0]), float(points[v][1]))
        if dist2d(pu, pv) <= tol:
            continue

        incident_faces: list[int] = []
        for idx, face in enumerate(faces):
            orig = [(float(p[0]), float(p[1])) for p in face["original"]]
            n = len(orig)
            has_edge = False
            for i in range(n):
                e0 = orig[i]
                e1 = orig[(i + 1) % n]
                if (dist2d(e0, pu) <= tol and dist2d(e1, pv) <= tol) or (
                    dist2d(e0, pv) <= tol and dist2d(e1, pu) <= tol
                ):
                    has_edge = True
                    break
                # Also handle case where crease is a subsegment of a face edge.
                if _point_on_segment(pu, e0, e1, tol) and _point_on_segment(pv, e0, e1, tol):
                    has_edge = True
                    break
            if has_edge:
                incident_faces.append(idx)

        if len(incident_faces) >= 2:
            # Map crease endpoints via the first incident face's isometry.
            iso = faces[incident_faces[0]].get("isometry")
            if iso and len(iso) == 6:
                fu = apply_isometry(iso, pu)
                fv = apply_isometry(iso, pv)
            else:
                # Fallback: locate vertices directly in original/folded arrays.
                orig0 = faces[incident_faces[0]]["original"]
                fold0 = faces[incident_faces[0]]["folded"]
                fu = fv = None
                for op, fp in zip(orig0, fold0):
                    if dist2d((op[0], op[1]), pu) <= tol:
                        fu = (float(fp[0]), float(fp[1]))
                    if dist2d((op[0], op[1]), pv) <= tol:
                        fv = (float(fp[0]), float(fp[1]))
                if fu is None or fv is None:
                    continue
            matches.append((incident_faces[0], incident_faces[1], fu, fv))

    return matches


# ---------------------------------------------------------------------------
# High-level mesh builders (Option A & Option B)
# ---------------------------------------------------------------------------


def build_folded_mesh(
    data: dict,
    *,
    target_size: float = 100.0,
    layer_thickness: float = 0.4,
    layer_gap: float = 0.0,
    connect_hinges: bool = False,
    hinge_width: float = 0.8,
    bend_segments: int = 10,
) -> tuple[list[Triangle3D], dict]:
    """Option A: build layered 3D relief of the folded origami state."""
    faces = data.get("faces", [])
    if not faces:
        raise ValueError("JSON contains no faces to extrude")

    # Compute XY bounding box across all folded faces.
    all_folded_pts: list[Point2D] = []
    for face in faces:
        for pt in face["folded"]:
            all_folded_pts.append((float(pt[0]), float(pt[1])))
    min_x, min_y, max_x, max_y = compute_bbox(all_folded_pts)
    extent = max(max_x - min_x, max_y - min_y)
    if extent <= EPS:
        raise ValueError("Degenerate folded geometry (zero XY extent)")
    scale = target_size / extent

    min_layer = min(int(f["layer"]) for f in faces)
    max_layer = max(int(f["layer"]) for f in faces)
    step = layer_thickness + layer_gap

    triangles: list[Triangle3D] = []
    face_z_ranges: list[tuple[float, float]] = []
    folded_polys: list[list[Point2D]] = []

    for face in faces:
        layer_idx = int(face["layer"]) - min_layer
        z0 = layer_idx * step
        z1 = z0 + layer_thickness
        face_z_ranges.append((z0, z1))
        poly = apply_transform(face["folded"], min_x, min_y, scale)
        folded_polys.append(poly)
        triangles.extend(extrude_polygon(poly, z0, z1))

    hinges_added = 0
    if connect_hinges and hinge_width > 0.0:
        points = [(float(p[0]), float(p[1])) for p in data.get("points", [])]
        creases = data.get("creases", [])
        if points and creases:
            p_min_x, p_min_y, p_max_x, p_max_y = compute_bbox(points)
            paper_extent = max(p_max_x - p_min_x, p_max_y - p_min_y, 1.0)
            match_tol = max(1e-5 * paper_extent, 1e-6)
            matches = _find_crease_matches(faces, points, creases, match_tol)
            for idx_a, idx_b, fu, fv in matches:
                za0, za1 = face_z_ranges[idx_a]
                zb0, zb1 = face_z_ranges[idx_b]
                if abs(za0 - zb0) <= EPS:
                    continue
                if za0 < zb0:
                    z_lo0, z_lo1, z_hi0, z_hi1 = za0, za1, zb0, zb1
                else:
                    z_lo0, z_lo1, z_hi0, z_hi1 = zb0, zb1, za0, za1

                sa = ((fu[0] - min_x) * scale, (fu[1] - min_y) * scale)
                sb = ((fv[0] - min_x) * scale, (fv[1] - min_y) * scale)
                seg_dx = sb[0] - sa[0]
                seg_dy = sb[1] - sa[1]
                seg_len = math.hypot(seg_dx, seg_dy)
                if seg_len <= EPS:
                    continue

                side_a = _face_side_of_segment(folded_polys[idx_a], sa, sb)
                side_b = _face_side_of_segment(folded_polys[idx_b], sa, sb)
                if side_a != 0 and side_a == side_b:
                    # 180-degree fold: both faces lie on the `side_a * n_L` side, so the
                    # semicircular paper bend wraps strictly outward on `-side_a * n_L`.
                    n_lx = -seg_dy / seg_len
                    n_ly = seg_dx / seg_len
                    n_out = (-side_a * n_lx, -side_a * n_ly)
                    bend_tris = extrude_fold_bend(
                        sa,
                        sb,
                        n_out,
                        z_lo0,
                        z_lo1,
                        z_hi0,
                        z_hi1,
                        segments=bend_segments,
                    )
                    if bend_tris:
                        triangles.extend(bend_tris)
                        hinges_added += 1
                else:
                    bar = segment_bar_polygon(sa, sb, hinge_width)
                    if bar:
                        triangles.extend(extrude_polygon(bar, z_lo0, z_hi1))
                        hinges_added += 1

    stats = {
        "mode": "folded",
        "num_faces": len(faces),
        "num_layers": max_layer - min_layer + 1,
        "hinges_added": hinges_added,
        "scale": scale,
        "size_x_mm": (max_x - min_x) * scale,
        "size_y_mm": (max_y - min_y) * scale,
        "size_z_mm": (max_layer - min_layer) * step + layer_thickness,
        "num_triangles": len(triangles),
    }
    return triangles, stats


def build_plate_mesh(
    data: dict,
    *,
    target_size: float = 100.0,
    base_thickness: float = 2.0,
    crease_width: float = 1.2,
    mountain_height: float = 1.2,
    valley_height: float = 0.6,
) -> tuple[list[Triangle3D], dict]:
    """Option B: build flat crease-pattern plate with raised M/V ridges."""
    points_raw = data.get("points", [])
    num_corners = int(data.get("num_corners", 0))
    if num_corners < 3 or len(points_raw) < num_corners:
        raise ValueError(
            f"JSON must have at least 3 corner points (got num_corners={num_corners}, "
            f"len(points)={len(points_raw)})"
        )

    points = [(float(p[0]), float(p[1])) for p in points_raw]
    contour = points[:num_corners]
    min_x, min_y, max_x, max_y = compute_bbox(contour)
    extent = max(max_x - min_x, max_y - min_y)
    if extent <= EPS:
        raise ValueError("Degenerate paper contour (zero XY extent)")
    scale = target_size / extent

    triangles: list[Triangle3D] = []

    # 1. Base plate from z = 0 to z = base_thickness.
    plate_poly = apply_transform(contour, min_x, min_y, scale)
    triangles.extend(extrude_polygon(plate_poly, 0.0, base_thickness))

    # 2. Raised ridges along each crease (distinct heights for M and V).
    creases = data.get("creases", [])
    ridges_m = 0
    ridges_v = 0
    max_z = base_thickness
    for crease in creases:
        u = int(crease["u"])
        v = int(crease["v"])
        if u < 0 or v < 0 or u >= len(points) or v >= len(points):
            continue
        ctype = str(crease.get("type", "M")).upper()
        if ctype == "M":
            height = mountain_height
            ridges_m += 1
        elif ctype == "V":
            height = valley_height
            ridges_v += 1
        else:
            height = min(mountain_height, valley_height)

        if height <= 0.0:
            continue

        pa = ((points[u][0] - min_x) * scale, (points[u][1] - min_y) * scale)
        pb = ((points[v][0] - min_x) * scale, (points[v][1] - min_y) * scale)
        bar = segment_bar_polygon(pa, pb, crease_width)
        if bar:
            z_top = base_thickness + height
            triangles.extend(extrude_polygon(bar, base_thickness, z_top))
            if z_top > max_z:
                max_z = z_top

    stats = {
        "mode": "plate",
        "num_corners": num_corners,
        "num_creases_M": ridges_m,
        "num_creases_V": ridges_v,
        "scale": scale,
        "size_x_mm": (max_x - min_x) * scale,
        "size_y_mm": (max_y - min_y) * scale,
        "size_z_mm": max_z,
        "num_triangles": len(triangles),
    }
    return triangles, stats


# ---------------------------------------------------------------------------
# Exporters (Binary STL, ASCII STL, OBJ)
# ---------------------------------------------------------------------------


def write_stl_binary(
    path: Path, triangles: Sequence[Triangle3D], header_text: str = "Origami 3D Print"
) -> None:
    """Write a binary STL file."""
    header = header_text.encode("ascii", errors="replace")[:80].ljust(80, b"\x00")
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as f:
        f.write(header)
        f.write(struct.pack("<I", len(triangles)))
        pack_tri = struct.Struct("<12fH").pack
        for tri in triangles:
            nx, ny, nz = triangle_normal(tri)
            (x0, y0, z0), (x1, y1, z1), (x2, y2, z2) = tri
            f.write(pack_tri(nx, ny, nz, x0, y0, z0, x1, y1, z1, x2, y2, z2, 0))


def write_stl_ascii(
    path: Path, triangles: Sequence[Triangle3D], solid_name: str = "origami"
) -> None:
    """Write an ASCII STL file."""
    safe_name = "".join(c if c.isalnum() or c in "_-" else "_" for c in solid_name) or "origami"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="ascii") as f:
        f.write(f"solid {safe_name}\n")
        for tri in triangles:
            nx, ny, nz = triangle_normal(tri)
            (x0, y0, z0), (x1, y1, z1), (x2, y2, z2) = tri
            f.write(f"  facet normal {nx:.6e} {ny:.6e} {nz:.6e}\n")
            f.write("    outer loop\n")
            f.write(f"      vertex {x0:.6e} {y0:.6e} {z0:.6e}\n")
            f.write(f"      vertex {x1:.6e} {y1:.6e} {z1:.6e}\n")
            f.write(f"      vertex {x2:.6e} {y2:.6e} {z2:.6e}\n")
            f.write("    endloop\n")
            f.write("  endfacet\n")
        f.write(f"endsolid {safe_name}\n")


def write_obj(
    path: Path, triangles: Sequence[Triangle3D], object_name: str = "origami"
) -> None:
    """Write a Wavefront OBJ file with deduplicated vertices."""
    safe_name = "".join(c if c.isalnum() or c in "_-" else "_" for c in object_name) or "origami"
    vert_index: dict[tuple[int, int, int], int] = {}
    vertices: list[Point3D] = []
    faces_idx: list[tuple[int, int, int]] = []

    def get_vid(p: Point3D) -> int:
        key = (round(p[0] * 1e6), round(p[1] * 1e6), round(p[2] * 1e6))
        vid = vert_index.get(key)
        if vid is None:
            vid = len(vertices) + 1  # OBJ indices are 1-based
            vert_index[key] = vid
            vertices.append(p)
        return vid

    for a, b, c in triangles:
        faces_idx.append((get_vid(a), get_vid(b), get_vid(c)))

    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        f.write(f"# Generated by scripts/print3d.py\n")
        f.write(f"o {safe_name}\n")
        for x, y, z in vertices:
            f.write(f"v {x:.6f} {y:.6f} {z:.6f}\n")
        for i0, i1, i2 in faces_idx:
            f.write(f"f {i0} {i1} {i2}\n")


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def default_output_path(input_path: Path, mode: str, fmt: str) -> Path:
    ext = ".obj" if fmt == "obj" else ".stl"
    name = input_path.name
    if name.endswith(".fold.json"):
        stem = name[: -len(".fold.json")]
    elif name.endswith(".json"):
        stem = name[: -len(".json")]
    else:
        stem = input_path.stem
    suffix = "" if mode == "folded" else f"_{mode}"
    return input_path.with_name(f"{stem}{suffix}{ext}")


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Convert an Origami-Point-Flat-Folding-SAT exported JSON into a "
            "3D-printable STL or OBJ mesh."
        )
    )
    parser.add_argument(
        "input",
        type=Path,
        help="Path to the exported .fold.json file (e.g. plot/export/gre.fold.json)",
    )
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        default=None,
        help="Output mesh path (default: alongside input with .stl or .obj extension)",
    )
    parser.add_argument(
        "--mode",
        choices=("folded", "plate"),
        default="folded",
        help="Mesh mode: 'folded' (Option A, layered relief, default) or 'plate' (Option B, crease plate)",
    )
    parser.add_argument(
        "--format",
        dest="fmt",
        choices=("binary", "ascii", "obj"),
        default="binary",
        help="Output format: 'binary' STL (default), 'ascii' STL, or 'obj'",
    )
    parser.add_argument(
        "--size",
        type=float,
        default=100.0,
        help="Target maximum XY dimension in mm (default: 100.0)",
    )
    parser.add_argument(
        "--allow-unfoldable",
        action="store_true",
        help="Allow exporting even if JSON reports foldable=false (diagnostic use)",
    )

    # Option A (folded) parameters
    folded_group = parser.add_argument_group("folded mode options (Option A)")
    folded_group.add_argument(
        "--layer-thickness",
        type=float,
        default=0.4,
        help="Thickness of each face layer in mm (default: 0.4)",
    )
    folded_group.add_argument(
        "--layer-gap",
        type=float,
        default=0.0,
        help="Extra vertical gap between consecutive layers in mm (default: 0.0)",
    )
    folded_group.add_argument(
        "--connect-hinges",
        action="store_true",
        help="Connect adjacent layers along shared creases with outward semicircular paper-fold bends",
    )
    folded_group.add_argument(
        "--hinge-width",
        type=float,
        default=0.8,
        help="Fallback connector width in mm (set 0 to disable hinges; default: 0.8)",
    )
    folded_group.add_argument(
        "--bend-segments",
        type=int,
        default=10,
        help="Angular segments per 180-degree curved fold bend when --connect-hinges is enabled (default: 10)",
    )

    # Option B (plate) parameters
    plate_group = parser.add_argument_group("plate mode options (Option B)")
    plate_group.add_argument(
        "--base-thickness",
        type=float,
        default=2.0,
        help="Base plate thickness in mm (default: 2.0)",
    )
    plate_group.add_argument(
        "--crease-width",
        type=float,
        default=1.2,
        help="Width of raised crease ridges in mm (default: 1.2)",
    )
    plate_group.add_argument(
        "--mountain-height",
        type=float,
        default=1.2,
        help="Height of Mountain (M) ridges above base plate in mm (default: 1.2)",
    )
    plate_group.add_argument(
        "--valley-height",
        type=float,
        default=0.6,
        help="Height of Valley (V) ridges above base plate in mm (default: 0.6)",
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

    with args.input.open("r", encoding="utf-8") as f:
        data = json.load(f)

    if args.mode == "folded" and not data.get("foldable", False) and not args.allow_unfoldable:
        msg = data.get("message", "pattern is not globally flat-foldable")
        print(
            f"Error: '{args.input}' has foldable=false ({msg}). "
            "Pass --allow-unfoldable to export anyway, or use --mode plate.",
            file=sys.stderr,
        )
        return 1

    if args.mode == "folded":
        if args.layer_thickness <= 0.0:
            print("Error: --layer-thickness must be positive", file=sys.stderr)
            return 2
        if args.layer_gap < 0.0:
            print("Error: --layer-gap must be >= 0", file=sys.stderr)
            return 2
        triangles, stats = build_folded_mesh(
            data,
            target_size=args.size,
            layer_thickness=args.layer_thickness,
            layer_gap=args.layer_gap,
            connect_hinges=args.connect_hinges,
            hinge_width=args.hinge_width,
            bend_segments=args.bend_segments,
        )
    else:
        if args.base_thickness <= 0.0:
            print("Error: --base-thickness must be positive", file=sys.stderr)
            return 2
        triangles, stats = build_plate_mesh(
            data,
            target_size=args.size,
            base_thickness=args.base_thickness,
            crease_width=args.crease_width,
            mountain_height=args.mountain_height,
            valley_height=args.valley_height,
        )

    out_path = args.output or default_output_path(args.input, args.mode, args.fmt)
    graph_name = str(data.get("graph", args.input.stem))

    if args.fmt == "binary":
        write_stl_binary(out_path, triangles, header_text=f"Origami {graph_name} ({args.mode})")
    elif args.fmt == "ascii":
        write_stl_ascii(out_path, triangles, solid_name=f"{graph_name}_{args.mode}")
    else:
        write_obj(out_path, triangles, object_name=f"{graph_name}_{args.mode}")

    print(
        f"Wrote {out_path} ({args.fmt}, mode={stats['mode']}): "
        f"{stats['num_triangles']} triangles, "
        f"bbox={stats['size_x_mm']:.2f} x {stats['size_y_mm']:.2f} x {stats['size_z_mm']:.2f} mm"
    )
    if stats["mode"] == "folded":
        extra = f", hinges={stats['hinges_added']}" if args.connect_hinges else ""
        print(f"  faces={stats['num_faces']}, layers={stats['num_layers']}{extra}")
    else:
        print(
            f"  corners={stats['num_corners']}, "
            f"creases M={stats['num_creases_M']}, V={stats['num_creases_V']}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
