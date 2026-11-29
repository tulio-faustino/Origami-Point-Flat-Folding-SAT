#include "face_graph.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <map>
#include <sstream>
#include <utility>

namespace foldability {

namespace {

// Squared distance from (px, py) to the segment (sx1,sy1)-(sx2,sy2).
double distance2_to_segment(double px, double py,
                            double sx1, double sy1, double sx2, double sy2) {
    const double vx = sx2 - sx1;
    const double vy = sy2 - sy1;
    const double wx = px - sx1;
    const double wy = py - sy1;
    const double len2 = vx * vx + vy * vy;
    double t = (len2 > 0.0) ? (wx * vx + wy * vy) / len2 : 0.0;
    if (t < 0.0) t = 0.0;
    else if (t > 1.0) t = 1.0;
    const double dx = px - (sx1 + t * vx);
    const double dy = py - (sy1 + t * vy);
    return dx * dx + dy * dy;
}

// Projection parameter of (px,py) onto the segment (sx1,sy1)-(sx2,sy2).
double projection_parameter(double px, double py,
                            double sx1, double sy1, double sx2, double sy2) {
    const double vx = sx2 - sx1;
    const double vy = sy2 - sy1;
    const double len2 = vx * vx + vy * vy;
    if (len2 <= 0.0) return 0.0;
    return ((px - sx1) * vx + (py - sy1) * vy) / len2;
}

// CCW angle of direction (dx, dy) measured from the +x axis, in [0, 2*pi).
double direction_angle(double dx, double dy) {
    if (dx * dx + dy * dy < 1e-18) return 0.0;
    double a = std::atan2(dy, dx);
    if (!std::isfinite(a)) return 0.0;
    a = std::fmod(a, 2.0 * PI);
    if (a < 0.0) a += 2.0 * PI;
    return a;
}

} // namespace

face_graph::face_graph(const origamiGraph& graph) : graph_(graph) {
    // The paper outline must be present and non-degenerate.
    const int corners = graph_.num_corners();
    if (corners < kMinCorners) {
        error_ = "the crease pattern has no valid paper outline";
        return;
    }
    if (graph_.points.empty() || graph_.edges.empty()) {
        error_ = "the crease pattern has no points or no creases";
        return;
    }

    // 1. Boundary cycle (corners + any point lying on the outline), CCW.
    std::vector<int> boundary;
    if (!build_boundary_cycle(boundary)) {
        return;
    }

    // 2. Build the undirected segments of the subdivision: every crease, plus
    //    one boundary arc between each consecutive pair of boundary points.
    //    Each segment is stored as (from, to, crease_id), crease_id == -1 for
    //    boundary arcs.
    struct segment {
        int from;
        int to;
        int crease_id;
    };
    std::vector<segment> segments;

    for (const edge& e : graph_.edges) {
        segments.push_back({e.p1.id, e.p2.id, e.id});
    }
    const int bsize = static_cast<int>(boundary.size());
    for (int i = 0; i < bsize; ++i) {
        segments.push_back({boundary[i], boundary[(i + 1) % bsize], -1});
    }

    // 3. Two half-edges per segment (twin of each other).
    half_edges_.clear();
    half_edges_.reserve(segments.size() * 2);
    for (const segment& s : segments) {
        half_edge h1;
        h1.from = s.from;
        h1.to = s.to;
        h1.crease_id = s.crease_id;
        half_edge h2;
        h2.from = s.to;
        h2.to = s.from;
        h2.crease_id = s.crease_id;
        half_edges_.push_back(h1);
        half_edges_.push_back(h2);
    }
    const int num_he = static_cast<int>(half_edges_.size());
    for (int i = 0; i < num_he; ++i) {
        half_edges_[i].id = i;
        half_edges_[i].twin = i ^ 1;
    }

    // 4. Sort the outgoing half-edges of every point counter-clockwise.
    std::map<int, std::vector<int>> outgoing;
    for (const half_edge& h : half_edges_) {
        outgoing[h.from].push_back(h.id);
    }
    for (auto& [point_id, ids] : outgoing) {
        (void)point_id;
        const point& p = graph_.points[static_cast<std::size_t>(
            half_edges_[static_cast<std::size_t>(ids.front())].from)];
        std::stable_sort(ids.begin(), ids.end(), [&](int a, int b) {
            const half_edge& ha = half_edges_[static_cast<std::size_t>(a)];
            const half_edge& hb = half_edges_[static_cast<std::size_t>(b)];
            const point& pa = graph_.points[static_cast<std::size_t>(ha.to)];
            const point& pb = graph_.points[static_cast<std::size_t>(hb.to)];
            const double aa = direction_angle(pa.pos_x - p.pos_x,
                                              pa.pos_y - p.pos_y);
            const double ab = direction_angle(pb.pos_x - p.pos_x,
                                              pb.pos_y - p.pos_y);
            if (aa < ab) return true;
            if (aa > ab) return false;
            return a < b;
        });
    }

    // 5. next(h) = the outgoing half-edge at to(h) that immediately PRECEDES
    //    twin(h) in counter-clockwise order (cyclic). This walks the boundary
    //    of each face with the face interior on the left: the face on the left
    //    of h is the sector just counter-clockwise before twin(h).
    for (half_edge& h : half_edges_) {
        const int at = h.to;
        const std::vector<int>& ids = outgoing[at];
        if (ids.empty()) continue;

        // Find twin(h) inside the sorted outgoing list of `at`.
        auto it = std::find(ids.begin(), ids.end(), h.twin);
        if (it == ids.end()) continue;
        const auto idx = static_cast<std::size_t>(it - ids.begin());
        h.next = ids[(idx + ids.size() - 1) % ids.size()];
    }

    // 6. Enumerate faces by following next pointers.
    faces_.clear();
    for (half_edge& h : half_edges_) {
        if (h.face != -1) continue;

        face f;
        f.id = static_cast<int>(faces_.size());
        int cur = h.id;
        double area2 = 0.0; // twice the signed area
        do {
            half_edges_[static_cast<std::size_t>(cur)].face = f.id;
            f.half_edges.push_back(cur);

            const half_edge& he = half_edges_[static_cast<std::size_t>(cur)];
            if (he.crease_id >= 0) {
                f.crease_ids.push_back(he.crease_id);
            }

            const point& a = graph_.points[static_cast<std::size_t>(he.from)];
            const point& b = graph_.points[static_cast<std::size_t>(he.to)];
            area2 += a.pos_x * b.pos_y - b.pos_x * a.pos_y;

            cur = he.next;
        } while (cur != h.id);

        f.signed_area = 0.5 * area2;
        f.exterior = (f.signed_area < 0.0);
        faces_.push_back(std::move(f));
    }

    // 7. Identify the exterior face (the single face with negative area).
    exterior_face_ = -1;
    for (const face& f : faces_) {
        if (f.exterior) {
            exterior_face_ = f.id;
            break;
        }
    }

    // 8. Euler formula check: F = E - V + 2 for the connected paper.
    int vcount = 0;
    for (const auto& [point_id, ids] : outgoing) {
        (void)point_id;
        if (!ids.empty()) ++vcount;
    }
    const int ecount = static_cast<int>(segments.size());
    const int fcount = static_cast<int>(faces_.size());
    const bool euler_ok = (fcount == ecount - vcount + 2);

    valid_ = (exterior_face_ >= 0);
    if (!valid_) {
        error_ = "no exterior face found (degenerate outline?)";
        return;
    }
    if (!euler_ok) {
        std::ostringstream oss;
        oss << "Euler check failed: F=" << fcount << " E=" << ecount
            << " V=" << vcount << " (expected F = E - V + 2)";
        error_ = oss.str();
        // Keep the graph valid for debugging, but mark the warning on stderr.
        std::fprintf(stderr, "face_graph: %s\n", error_.c_str());
    }
}

bool face_graph::build_boundary_cycle(std::vector<int>& cycle) {
    cycle.clear();

    const std::vector<point> corners = graph_.corners();
    const int n = static_cast<int>(corners.size());
    if (n < kMinCorners) {
        error_ = "the crease pattern needs at least 3 corners";
        return false;
    }

    const double eps = kBoundaryEpsFactor * graph_.paper_scale();
    const double eps2 = eps * eps;

    // For each outline segment, collect the ids of the graph points that lie
    // strictly inside it (away from the two corners by more than eps), together
    // with their projection parameter.
    std::vector<std::vector<std::pair<double, int>>> per_segment(n);

    for (int i = 0; i < n; ++i) {
        const point& c0 = corners[static_cast<std::size_t>(i)];
        const point& c1 = corners[static_cast<std::size_t>((i + 1) % n)];

        for (const point& p : graph_.points) {
            if (p.id == c0.id || p.id == c1.id) continue;
            if (distance2_to_segment(p.pos_x, p.pos_y,
                                     c0.pos_x, c0.pos_y,
                                     c1.pos_x, c1.pos_y) > eps2) {
                continue;
            }
            const double t = projection_parameter(p.pos_x, p.pos_y,
                                                  c0.pos_x, c0.pos_y,
                                                  c1.pos_x, c1.pos_y);
            // Only strictly interior points (a point near a corner is handled
            // as that corner; planarization should have merged duplicates).
            if (t <= eps || t >= 1.0 - eps) continue;
            per_segment[static_cast<std::size_t>(i)].push_back({t, p.id});
        }

        std::sort(per_segment[static_cast<std::size_t>(i)].begin(),
                  per_segment[static_cast<std::size_t>(i)].end());
    }

    // Corners in CCW order, with the intermediate points inserted in order
    // along each segment.
    for (int i = 0; i < n; ++i) {
        cycle.push_back(corners[static_cast<std::size_t>(i)].id);
        for (const auto& [t, pid] : per_segment[static_cast<std::size_t>(i)]) {
            (void)t;
            cycle.push_back(pid);
        }
    }
    return true;
}

int face_graph::num_interior_faces() const {
    int count = 0;
    for (const face& f : faces_) {
        if (!f.exterior) ++count;
    }
    return count;
}

std::vector<std::pair<double, double>> face_graph::face_polygon(int face_id) const {
    std::vector<std::pair<double, double>> poly;
    if (face_id < 0 || face_id >= static_cast<int>(faces_.size())) return poly;

    const face& f = faces_[static_cast<std::size_t>(face_id)];
    poly.reserve(f.half_edges.size());
    for (int he : f.half_edges) {
        const half_edge& h = half_edges_[static_cast<std::size_t>(he)];
        const point& p = graph_.points[static_cast<std::size_t>(h.from)];
        poly.push_back({p.pos_x, p.pos_y});
    }
    return poly;
}

} // namespace foldability
