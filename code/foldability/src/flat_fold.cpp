#include "flat_fold.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <list>
#include <map>
#include <queue>
#include <sstream>
#include <utility>
#include <vector>

#include "graph_types.hpp"

namespace foldability {

namespace {

using Poly = std::vector<std::pair<double, double>>;

// ---------------------------------------------------------------------------
// Small planar-geometry helpers.
// ---------------------------------------------------------------------------

double cross2(double ax, double ay, double bx, double by) {
    return ax * by - ay * bx;
}

// Reflection across the line through p=(px,py), q=(qx,qy), expressed as
// x' = M x + t. Returns the matrix/offset through the output parameters.
void reflection_across_line(double px, double py, double qx, double qy,
                            double& m00, double& m01,
                            double& m10, double& m11,
                            double& tx, double& ty) {
    const double dx = qx - px;
    const double dy = qy - py;
    const double len = std::hypot(dx, dy);
    if (len < 1e-15) {
        m00 = 1.0; m01 = 0.0; m10 = 0.0; m11 = 1.0; tx = 0.0; ty = 0.0;
        return;
    }
    const double ux = dx / len;
    const double uy = dy / len;
    // R = 2 u u^T - I
    m00 = 2.0 * ux * ux - 1.0;
    m01 = 2.0 * ux * uy;
    m10 = 2.0 * ux * uy;
    m11 = 2.0 * uy * uy - 1.0;
    const double dot = px * ux + py * uy;
    tx = 2.0 * (px - dot * ux);
    ty = 2.0 * (py - dot * uy);
}

// Compose parent after r:  x -> parent(r(x)).
isometry compose_isometry(const isometry& parent, const isometry& r) {
    isometry out;
    out.m00 = parent.m00 * r.m00 + parent.m01 * r.m10;
    out.m01 = parent.m00 * r.m01 + parent.m01 * r.m11;
    out.m10 = parent.m10 * r.m00 + parent.m11 * r.m10;
    out.m11 = parent.m10 * r.m01 + parent.m11 * r.m11;
    out.tx = parent.m00 * r.tx + parent.m01 * r.ty + parent.tx;
    out.ty = parent.m10 * r.tx + parent.m11 * r.ty + parent.ty;
    return out;
}

// Twice the signed area of a polygon (positive when counter-clockwise).
double area2(const Poly& poly) {
    if (poly.size() < 3) return 0.0;
    double s = 0.0;
    for (std::size_t i = 0; i < poly.size(); ++i) {
        const auto& a = poly[i];
        const auto& b = poly[(i + 1) % poly.size()];
        s += a.first * b.second - b.first * a.second;
    }
    return s;
}

// Removes consecutive duplicate / collinear vertices and makes the polygon
// counter-clockwise. A degenerate polygon (area below eps^2) becomes empty.
void normalize_polygon(Poly& poly, double eps) {
    if (poly.size() < 3) { poly.clear(); return; }

    // Drop consecutive duplicates.
    Poly dedup;
    for (const auto& p : poly) {
        if (!dedup.empty()) {
            const auto& q = dedup.back();
            if (std::hypot(p.first - q.first, p.second - q.second) <= eps) {
                continue;
            }
        }
        dedup.push_back(p);
    }
    // Also drop a closing duplicate.
    while (dedup.size() >= 2) {
        const auto& a = dedup.front();
        const auto& b = dedup.back();
        if (std::hypot(a.first - b.first, a.second - b.second) > eps) break;
        dedup.pop_back();
    }
    poly.swap(dedup);
    if (poly.size() < 3) { poly.clear(); return; }

    // Drop collinear vertices.
    Poly cleaned;
    const std::size_t n = poly.size();
    for (std::size_t i = 0; i < n; ++i) {
        const auto& a = poly[(i + n - 1) % n];
        const auto& b = poly[i];
        const auto& c = poly[(i + 1) % n];
        const double cr = cross2(b.first - a.first, b.second - a.second,
                                 c.first - b.first, c.second - b.second);
        if (std::abs(cr) > eps) cleaned.push_back(b);
    }
    poly.swap(cleaned);
    if (poly.size() < 3) { poly.clear(); return; }

    // Make it counter-clockwise.
    if (area2(poly) < 0.0) {
        std::reverse(poly.begin(), poly.end());
    }
}

// Sutherland-Hodgman: clip `subject` against the CONVEX polygon `clip`
// (both counter-clockwise). Returns the intersection polygon.
Poly clip_polygon(const Poly& subject, const Poly& clip) {
    Poly output = subject;
    const std::size_t cn = clip.size();
    for (std::size_t i = 0; i < cn; ++i) {
        const auto& a = clip[i];
        const auto& b = clip[(i + 1) % cn];
        if (output.empty()) break;

        Poly input;
        input.swap(output);
        output.clear();

        for (std::size_t j = 0; j < input.size(); ++j) {
            const auto& cur = input[j];
            const auto& prev = input[(j + input.size() - 1) % input.size()];

            const double cur_side = cross2(b.first - a.first, b.second - a.second,
                                           cur.first - a.first, cur.second - a.second);
            const double prev_side = cross2(b.first - a.first, b.second - a.second,
                                            prev.first - a.first, prev.second - a.second);

            // Inside (left of the edge) for CCW clip polygon.
            if (cur_side >= 0.0) {
                if (prev_side < 0.0) {
                    // Crossing: compute intersection of edge prev->cur with clip
                    // edge a->b.
                    const double px = cur.first - prev.first;
                    const double py = cur.second - prev.second;
                    const double qx = b.first - a.first;
                    const double qy = b.second - a.second;
                    const double denom = cross2(px, py, qx, qy);
                    if (std::abs(denom) > 1e-18) {
                        const double t = cross2(a.first - prev.first,
                                                a.second - prev.second, qx, qy) / denom;
                        output.push_back({prev.first + t * px, prev.second + t * py});
                    }
                }
                output.push_back(cur);
            } else if (prev_side >= 0.0) {
                const double px = cur.first - prev.first;
                const double py = cur.second - prev.second;
                const double qx = b.first - a.first;
                const double qy = b.second - a.second;
                const double denom = cross2(px, py, qx, qy);
                if (std::abs(denom) > 1e-18) {
                    const double t = cross2(a.first - prev.first,
                                            a.second - prev.second, qx, qy) / denom;
                    output.push_back({prev.first + t * px, prev.second + t * py});
                }
            }
        }
    }
    return output;
}

// True when the counter-clockwise polygon has an ear at vertex i.
bool is_ear(const Poly& poly, std::size_t i, double eps) {
    const std::size_t n = poly.size();
    if (n < 3) return false;
    const auto& a = poly[(i + n - 1) % n];
    const auto& b = poly[i];
    const auto& c = poly[(i + 1) % n];

    if (cross2(b.first - a.first, b.second - a.second,
               c.first - b.first, c.second - b.second) <= eps) {
        return false; // not convex
    }
    // No other vertex strictly inside the triangle (a, b, c).
    for (std::size_t j = 0; j < n; ++j) {
        if (j == (i + n - 1) % n || j == i || j == (i + 1) % n) continue;
        const auto& p = poly[j];
        const double d1 = cross2(b.first - a.first, b.second - a.second,
                                 p.first - a.first, p.second - a.second);
        const double d2 = cross2(c.first - b.first, c.second - b.second,
                                 p.first - b.first, p.second - b.second);
        const double d3 = cross2(a.first - c.first, a.second - c.second,
                                 p.first - c.first, p.second - c.second);
        if (d1 > eps && d2 > eps && d3 > eps) return false;
    }
    return true;
}

// Ear-clipping triangulation of a CCW simple polygon. Returns triangles.
std::vector<Poly> triangulate(Poly poly, double eps) {
    std::vector<Poly> tris;
    while (poly.size() > 3) {
        bool clipped = false;
        for (std::size_t i = 0; i < poly.size(); ++i) {
            if (!is_ear(poly, i, eps)) continue;
            const std::size_t n = poly.size();
            const auto& a = poly[(i + n - 1) % n];
            const auto& b = poly[i];
            const auto& c = poly[(i + 1) % n];
            tris.push_back({a, b, c});
            poly.erase(poly.begin() + static_cast<long>(i));
            clipped = true;
            break;
        }
        if (!clipped) {
            // Degenerate input; give up (no overlap reported).
            return tris;
        }
    }
    if (poly.size() == 3) tris.push_back(poly);
    return tris;
}

// True when the two CCW polygons overlap with positive area.
bool polygons_overlap(Poly a, Poly b, double eps) {
    normalize_polygon(a, eps);
    normalize_polygon(b, eps);
    if (a.size() < 3 || b.size() < 3) return false;

    const double eps2 = eps * eps;
    for (const Poly& tri : triangulate(a, eps)) {
        Poly inter = clip_polygon(b, tri);
        if (inter.size() >= 3 && std::abs(area2(inter)) > eps2) {
            return true;
        }
    }
    return false;
}

} // namespace

// ---------------------------------------------------------------------------
// flat_fold_test
// ---------------------------------------------------------------------------

flat_fold_result flat_fold_test(const origamiGraph& graph,
                                const std::vector<char>& assignment) {
    flat_fold_result result;

    if (assignment.size() != graph.edges.size()) {
        result.message = "MV assignment size does not match the number of edges";
        return result;
    }

    // An interior vertex with an odd number of creases cannot fold flat. Reject
    // it up front (the layer-order cycle test alone would not catch it).
    {
        const double eps = kBoundaryEpsFactor * graph.paper_scale();
        for (const point& pt : graph.points) {
            const int deg = static_cast<int>(pt.local_edges.size());
            if (deg == 0 || deg % 2 == 0)
                continue;
            if (graph.is_boundary_point(pt.id))
                continue;
            if (graph.point_on_boundary(pt, eps))
                continue;
            std::ostringstream oss;
            oss << "NOT FOLDABLE: interior vertex " << pt.id
                << " has odd degree " << deg << " (cannot fold flat)";
            result.message = oss.str();
            return result;
        }
    }

    // 1. Extract faces.
    face_graph fg(graph);
    result.face_graph_valid = fg.valid();
    if (!fg.valid()) {
        result.message = "face extraction failed: " + fg.error();
        return result;
    }
    if (!fg.error().empty()) {
        result.message = fg.error(); // Euler warning, keep going
    }

    // 2. Relabel the interior faces.
    const int face_count = fg.num_interior_faces();
    result.num_faces = face_count;
    if (face_count == 0) {
        result.message = "no interior faces found";
        return result;
    }

    std::vector<int> relabel(fg.faces().size(), -1);
    int next = 0;
    for (const face& f : fg.faces()) {
        if (!f.exterior) relabel[static_cast<std::size_t>(f.id)] = next++;
    }

    // 3. Dual graph over interior faces, plus the left/right face of each
    //    crease (using the crease orientation p1 -> p2).
    struct dual_edge {
        int a;
        int b;
        int crease_id;
    };
    std::vector<dual_edge> dual_edges;
    std::map<int, std::pair<int, int>> crease_faces; // crease_id -> (left,right)

    for (const half_edge& h : fg.half_edges()) {
        if (h.crease_id < 0) continue;
        const edge& e = graph.edges[static_cast<std::size_t>(h.crease_id)];
        if (h.from == e.p1.id && h.to == e.p2.id) {
            crease_faces[h.crease_id].first = h.face;
        } else {
            crease_faces[h.crease_id].second = h.face;
        }
    }

    for (const auto& [crease_id, lr] : crease_faces) {
        const int l = lr.first;
        const int r = lr.second;
        if (l < 0 || r < 0) continue;
        const int L = relabel[static_cast<std::size_t>(l)];
        const int R = relabel[static_cast<std::size_t>(r)];
        if (L < 0 || R < 0) continue; // a crease on the exterior (should not happen)
        dual_edges.push_back({L, R, crease_id});
    }

    // Relabelled left/right face of each crease (indexed by edge id).
    std::vector<int> left_face(graph.edges.size(), -1);
    std::vector<int> right_face(graph.edges.size(), -1);
    for (const dual_edge& de : dual_edges) {
        left_face[static_cast<std::size_t>(de.crease_id)] = de.a;
        right_face[static_cast<std::size_t>(de.crease_id)] = de.b;
    }

    std::vector<std::vector<std::pair<int, int>>> adjacency(face_count);
    for (const dual_edge& de : dual_edges) {
        adjacency[static_cast<std::size_t>(de.a)].push_back({de.b, de.crease_id});
        adjacency[static_cast<std::size_t>(de.b)].push_back({de.a, de.crease_id});
    }

    // 4. BFS from face 0: folded isometries + layer order (insertion model).
    const int root = 0;
    std::vector<isometry> iso(face_count);
    std::vector<int> visited(face_count, 0);
    std::vector<int> parent(face_count, -1);
    std::vector<int> parent_crease(face_count, -1);

    std::list<int> order;
    order.push_back(root);
    std::vector<std::list<int>::iterator> iters(face_count);
    iters[static_cast<std::size_t>(root)] = order.begin();

    std::queue<int> q;
    q.push(root);
    visited[static_cast<std::size_t>(root)] = 1;

    while (!q.empty()) {
        const int a = q.front();
        q.pop();
        for (const auto& [b, crease_id] : adjacency[static_cast<std::size_t>(a)]) {
            if (visited[static_cast<std::size_t>(b)]) continue;
            visited[static_cast<std::size_t>(b)] = 1;
            parent[static_cast<std::size_t>(b)] = a;
            parent_crease[static_cast<std::size_t>(b)] = crease_id;

            // Folded isometry: T_b = T_a composed with the reflection across
            // the crease line.
            const edge& e = graph.edges[static_cast<std::size_t>(crease_id)];
            isometry refl;
            reflection_across_line(e.p1.pos_x, e.p1.pos_y,
                                   e.p2.pos_x, e.p2.pos_y,
                                   refl.m00, refl.m01, refl.m10, refl.m11,
                                   refl.tx, refl.ty);
            iso[static_cast<std::size_t>(b)] =
                compose_isometry(iso[static_cast<std::size_t>(a)], refl);

            // Layer order. For a crease directed p1 -> p2 with left face L and
            // right face R: mountain puts L below R (R above L), valley puts
            // R below L (L above R). `b` is the face being folded onto `a`.
            const char type = assignment[static_cast<std::size_t>(crease_id)];
            const bool b_is_right =
                (b == right_face[static_cast<std::size_t>(crease_id)]);
            const bool b_below_a =
                (type == 'M') ? !b_is_right : b_is_right;
            if (b_below_a) {
                iters[static_cast<std::size_t>(b)] =
                    order.insert(iters[static_cast<std::size_t>(a)], b);
            } else {
                auto after = iters[static_cast<std::size_t>(a)];
                ++after;
                iters[static_cast<std::size_t>(b)] = order.insert(after, b);
            }

            q.push(b);
        }
    }

    // Any interior face unreachable means the crease dual graph is disconnected.
    for (int i = 0; i < face_count; ++i) {
        if (!visited[static_cast<std::size_t>(i)]) {
            std::ostringstream oss;
            oss << "crease graph is disconnected (face " << i
                << " is not reachable from the root face)";
            result.message = oss.str();
            return result;
        }
    }

    result.layers.assign(face_count, 0);
    {
        int idx = 0;
        for (int f : order) {
            result.layers[static_cast<std::size_t>(f)] = idx++;
        }
    }
    result.face_isometries = std::move(iso);

    // 5. Constraint graph over faces (crease edges only determine foldability).
    //    Mountain: left face below right face (L -> R).
    //    Valley : right face below left face (R -> L).
    struct constraint {
        int from;
        int to;
        int crease_id; // -1 for overlap constraints
    };
    std::vector<constraint> constraints;
    std::vector<std::vector<int>> graph_dag(face_count);
    std::map<std::pair<int, int>, int> pair_to_crease;

    for (const dual_edge& de : dual_edges) {
        const char type = assignment[static_cast<std::size_t>(de.crease_id)];
        int from, to;
        if (type == 'M') {
            from = de.a; to = de.b; // left below right (right face above)
        } else {
            from = de.b; to = de.a; // right below left (left face above)
        }
        constraints.push_back({from, to, de.crease_id});
        graph_dag[static_cast<std::size_t>(from)].push_back(
            static_cast<int>(constraints.size()) - 1);
        const auto key = std::make_pair(std::min(de.a, de.b), std::max(de.a, de.b));
        pair_to_crease[key] = de.crease_id;
    }

    // 6. Folded overlap detection (diagnostics + fold plot).
    {
        const double eps = 1e-9 * graph.paper_scale();
        std::vector<Poly> folded(face_count);
        for (int i = 0; i < face_count; ++i) {
            // Recover the original face polygon through the face_graph id.
            // We stored relabeled ids; find the face_graph face id for i.
            int fg_id = -1;
            for (std::size_t fid = 0; fid < relabel.size(); ++fid) {
                if (relabel[fid] == i) { fg_id = static_cast<int>(fid); break; }
            }
            Poly poly = fg.face_polygon(fg_id);
            for (auto& [x, y] : poly) {
                double ox, oy;
                result.face_isometries[static_cast<std::size_t>(i)].apply(x, y, ox, oy);
                x = ox; y = oy;
            }
            normalize_polygon(poly, eps);
            folded[static_cast<std::size_t>(i)] = std::move(poly);
        }

        for (int i = 0; i < face_count; ++i) {
            for (int j = i + 1; j < face_count; ++j) {
                if (polygons_overlap(folded[static_cast<std::size_t>(i)],
                                     folded[static_cast<std::size_t>(j)], eps)) {
                    result.overlapping_faces.push_back({i, j});
                }
            }
        }
    }

    // 7. Acyclicity (DFS with colors). A back edge reveals a layer cycle.
    const int WHITE = 0, GRAY = 1, BLACK = 2;
    std::vector<int> color(face_count, WHITE);
    std::vector<int> stack;
    std::vector<int> edge_in_stack; // constraint index entering each stacked vertex
    bool cyclic = false;
    std::vector<int> cycle_faces;

    // Iterative DFS.
    std::vector<std::size_t> next_edge(face_count, 0);
    for (int start = 0; start < face_count && !cyclic; ++start) {
        if (color[static_cast<std::size_t>(start)] != WHITE) continue;

        stack.clear();
        stack.push_back(start);
        color[static_cast<std::size_t>(start)] = GRAY;
        edge_in_stack.assign(face_count, -1);

        while (!stack.empty() && !cyclic) {
            const int u = stack.back();
            bool pushed = false;
            while (next_edge[static_cast<std::size_t>(u)] <
                   graph_dag[static_cast<std::size_t>(u)].size()) {
                const int cidx = graph_dag[static_cast<std::size_t>(u)]
                    [next_edge[static_cast<std::size_t>(u)]++];
                const constraint& c = constraints[static_cast<std::size_t>(cidx)];
                const int v = c.to;
                if (color[static_cast<std::size_t>(v)] == WHITE) {
                    color[static_cast<std::size_t>(v)] = GRAY;
                    edge_in_stack[static_cast<std::size_t>(v)] = cidx;
                    stack.push_back(v);
                    pushed = true;
                    break;
                } else if (color[static_cast<std::size_t>(v)] == GRAY) {
                    // Back edge u -> v: cycle is the stack path v..u plus u.
                    cyclic = true;
                    bool collecting = false;
                    for (int f : stack) {
                        if (f == v) collecting = true;
                        if (collecting) cycle_faces.push_back(f);
                    }
                    cycle_faces.push_back(v); // close the cycle
                    break;
                }
            }
            if (!pushed) {
                color[static_cast<std::size_t>(u)] = BLACK;
                stack.pop_back();
            }
        }
    }

    if (cyclic) {
        result.foldable = false;

        // 7a. Greedy minimization of the returned layer cycle: repeatedly
        //     remove an intermediate face if the shortcut edge prev -> next is
        //     a real directed crease constraint, keeping the remaining sequence
        //     a valid directed cycle. Smaller cycles give S1 smaller clauses.
        auto has_directed_edge = [&](int u, int v) {
            for (int cidx : graph_dag[static_cast<std::size_t>(u)]) {
                if (constraints[static_cast<std::size_t>(cidx)].to == v) {
                    return true;
                }
            }
            return false;
        };
        auto pair_key = [](int a, int b) {
            return std::make_pair(std::min(a, b), std::max(a, b));
        };

        // cycle_faces is closed: [v, ..., u, v].
        std::vector<int> faces = cycle_faces;
        if (!faces.empty() && faces.front() == faces.back()) {
            faces.pop_back();
        }

        bool changed = true;
        while (changed) {
            changed = false;
            const int m = static_cast<int>(faces.size());
            if (m <= 3) break; // a 2-face cycle would need two opposite creases
            for (int i = 0; i < m && !changed; ++i) {
                const int prev = faces[(i - 1 + m) % m];
                const int next = faces[(i + 1) % m];
                if (has_directed_edge(prev, next) &&
                    pair_to_crease.find(pair_key(prev, next)) != pair_to_crease.end()) {
                    faces.erase(faces.begin() + i);
                    changed = true;
                }
            }
        }

        result.cycle_faces = std::move(faces);
        if (!result.cycle_faces.empty()) {
            result.cycle_faces.push_back(result.cycle_faces.front());
        }

        // Map consecutive cycle faces to their crease.
        for (std::size_t i = 0; i + 1 < result.cycle_faces.size(); ++i) {
            const int a = result.cycle_faces[i];
            const int b = result.cycle_faces[i + 1];
            const auto key = std::make_pair(std::min(a, b), std::max(a, b));
            auto it = pair_to_crease.find(key);
            if (it != pair_to_crease.end()) {
                result.cycle_creases.push_back(it->second);
            }
        }
        std::ostringstream oss;
        oss << "NOT FOLDABLE: layer-ordering cycle of " << result.cycle_faces.size() - 1
            << " faces";
        result.message = oss.str();
        return result;
    }

    result.foldable = true;
    {
        std::ostringstream oss;
        oss << "FOLDABLE: " << face_count << " faces, layer ordering is acyclic";
        result.message = oss.str();
    }
    return result;
}

} // namespace foldability
