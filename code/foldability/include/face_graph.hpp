#pragma once

#include <string>
#include <utility>
#include <vector>

#include "graph_types.hpp"

// ---------------------------------------------------------------------------
// Planar subdivision of the paper into faces (half-edge / DCEL).
//
// The subdivision is built from the creases (origamiGraph::edges) plus the
// paper outline (origamiGraph::boundary_segments()). The outline is subdivided
// at every graph point that lies on it, so a crease endpoint created on the
// border by extend_edges() becomes a proper vertex of the subdivision.
//
// Faces are enumerated by walking `next` pointers. Interior faces are
// traversed counter-clockwise (positive signed area) and the single exterior
// face is traversed clockwise (negative signed area).
//
// This module only depends on the geometry (graph_types.hpp); the foldability
// test itself lives in flat_fold.{hpp,cpp}.
// ---------------------------------------------------------------------------
namespace foldability {

// A directed half-edge of the subdivision.
struct half_edge {
    int id = -1;           // index into face_graph::half_edges()
    int from = -1;         // source point id (index into origamiGraph::points)
    int to = -1;           // target point id
    int twin = -1;         // index of the opposite half-edge
    int next = -1;         // index of the next half-edge of the same face
    int face = -1;         // face id (-1 before enumeration)
    int crease_id = -1;    // index into origamiGraph::edges (-1 for boundary arc)
};

// One face of the subdivision (an interior paper face or the exterior).
struct face {
    int id = -1;
    bool exterior = false;
    std::vector<int> half_edges;  // directed cycle around the face
    std::vector<int> crease_ids;  // creases bordering the face, in cycle order
    double signed_area = 0.0;     // positive for interior (CCW), negative exterior
};

class face_graph {
public:
    // Builds the subdivision of `graph` (crease pattern already planarized by
    // intersections/extend). `graph` is NOT copied; it must outlive this object.
    explicit face_graph(const origamiGraph& graph);

    bool valid() const { return valid_; }
    const std::string& error() const { return error_; }

    const std::vector<half_edge>& half_edges() const { return half_edges_; }
    const std::vector<face>& faces() const { return faces_; }

    // Index of the exterior face, or -1 when the graph is invalid.
    int exterior_face() const { return exterior_face_; }
    int num_interior_faces() const;

    // Polygon of face `face_id` in ORIGINAL coordinates. Interior faces come
    // out counter-clockwise (exterior face clockwise). Empty for a bad id.
    std::vector<std::pair<double, double>> face_polygon(int face_id) const;

private:
    // Subdivides the paper outline at every graph point lying on it and returns
    // the cyclic sequence of boundary point ids (counter-clockwise, corners
    // first, then the intermediate points in order along each outline segment).
    bool build_boundary_cycle(std::vector<int>& cycle);

    const origamiGraph& graph_;
    std::vector<half_edge> half_edges_;
    std::vector<face> faces_;
    int exterior_face_ = -1;
    bool valid_ = false;
    std::string error_;
};

} // namespace foldability
