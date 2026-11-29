#pragma once

#include <string>
#include <utility>
#include <vector>

#include "face_graph.hpp"
#include "graph_types.hpp"

// ---------------------------------------------------------------------------
// Global flat-foldability test (faces + layer ordering).
//
// Given a planarized crease pattern (intersections + extend already applied)
// and a mountain/valley assignment ('M' / 'V' per edge, indexed by edge id),
// decides whether the WHOLE paper can be folded flat without self-intersection.
//
// The test is the standard layer-ordering algorithm:
//   1. extract the faces of the crease pattern (face_graph),
//   2. for each crease derive the local layer order between its two adjacent
//      faces (mountain => left face below right face; valley => right below left),
//   3. build the directed constraint graph and check it is acyclic.
//
// Along the way each face is also assigned a folded isometry (composition of
// the reflections across the creases on the path from a root face) and a layer
// index; both are reported back for diagnostics and for the fold plot.
// ---------------------------------------------------------------------------
namespace foldability {

// A rigid motion of the plane:  p' = M p + t.
struct isometry {
    double m00 = 1.0;
    double m01 = 0.0;
    double m10 = 0.0;
    double m11 = 1.0;
    double tx = 0.0;
    double ty = 0.0;

    void apply(double x, double y, double& ox, double& oy) const {
        ox = m00 * x + m01 * y + tx;
        oy = m10 * x + m11 * y + ty;
    }
};

// Result of the global flat-foldability test.
struct flat_fold_result {
    bool foldable = false;      // true: the assignment folds flat globally
    bool face_graph_valid = false;
    std::string message;        // human-readable summary / error

    int num_faces = 0;          // interior faces (relabelled 0..num_faces-1)
    std::vector<isometry> face_isometries; // folded position of each face
    std::vector<int> layers;    // layer index of each face (topological order)

    // Faces of a detected layer-ordering cycle (empty when acyclic).
    std::vector<int> cycle_faces;
    // Creases on that cycle (indices into origamiGraph::edges).
    std::vector<int> cycle_creases;
    // Faces whose folded images overlap with positive area (for diagnostics).
    std::vector<std::pair<int, int>> overlapping_faces;
};

// Runs the global flat-foldability test.
flat_fold_result flat_fold_test(const origamiGraph& graph,
                                const std::vector<char>& assignment);

} // namespace foldability
