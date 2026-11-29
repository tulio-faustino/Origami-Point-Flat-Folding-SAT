#pragma once

#include <string>
#include <vector>

#include "graph_types.hpp"

// ---------------------------------------------------------------------------
// Selects the SMT encoding of the layer-ordering sub-problem (S3 variants):
//
//   kInteger    (a) integer heights h_f with strict  h_L < h_R   (baseline);
//   kRealEps    (b) real heights h_f with strict     h_L + eps < h_R, eps = 1e-9;
//   kRealEpsSym (c) (b) plus the symmetry break       h_root = 0.
//
// The console binary never mentions these directly: the frozen
// `fold_test ... [engine cegar|mono]` / `--solve-json --engine ...` CLI and the
// single-argument constructor are untouched. The encoding is picked by the
// GFP_ENCODING environment variable ("int", "real" or "real_sym"; default
// "int") so benchmark harnesses can select it without editing main.cpp.
//
// Optional diagnostic: setting GFP_UNSAT_CORE (any value) enables
// `produce-unsat-cores` and, on a monolithic UNSAT, prints to stderr the
// minimal set of creases whose booleans appear in the unsat core
// ("unsat-core: <n> assertion(s); <k> conflicting crease(s): ...").
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Monolithic global flat-foldability solver.
//
// Encodes the whole decision in a single SMT instance instead of enumerating
// mountain/valley assignments:
//
//   * the local rules (Maekawa-Justin and Big-Little-Big) are asserted over
//     the crease booleans x_e (see local_rules.hpp);
//   * an integer layer height h_f is introduced for every interior face;
//   * for every crease e with left face L and right face R the layer ordering
//     is asserted:
//
//         M  =>  h_L < h_R      (NOT x_e) OR (h_L < h_R)
//         V  =>  h_R < h_L      (x_e)     OR (h_R < h_L)
//
// An acyclic layer ordering exists iff such integer heights exist, so a single
// checkSat() decides global flat-foldability directly. Isometry / overlap /
// layer detection remain the job of flat_fold_test().
// ---------------------------------------------------------------------------
namespace foldability {

enum class HeightEncoding {
    kInteger,     // (a) integer heights, strict h_L < h_R (baseline)
    kRealEps,     // (b) real heights, strict h_L + 1e-9 < h_R
    kRealEpsSym,  // (c) (b) plus the symmetry break h_root = 0
};

class GlobalFoldSolver {
public:
    // Backward-compatible entry point: resolves HeightEncoding from the
    // GFP_ENCODING environment variable (default kInteger).
    explicit GlobalFoldSolver(const origamiGraph& graph);

    // Explicit entry point used by tests / harnesses that link the library
    // directly instead of driving the console binary.
    explicit GlobalFoldSolver(const origamiGraph& graph, HeightEncoding encoding);

    // Builds the SMT instance and decides it. Returns true on SAT, with
    // assignment() holding one 'M'/'V' per edge. Returns false on UNSAT or on
    // a rejected precondition (Kawasaki-Justin or an odd interior vertex), with
    // assignment() = {'U'} and message() explaining why.
    bool solve();

    // One 'M'/'V' per edge, indexed by edge id; valid when solve() returned
    // true, {'U'} otherwise.
    const std::vector<char>& assignment() const { return assignment_; }

    // Human-readable outcome / error of the last solve() (or constructor).
    const std::string& message() const { return message_; }

    // False when the constructor rejected the pattern on a local rule
    // (Kawasaki-Justin or an odd interior vertex), i.e. solve() failing is a
    // LOCAL UNSAT and not a "local assignments exist but none folds" verdict.
    // Callers use this to report UNSAT instead of NOT_GLOBALLY_FOLDABLE.
    bool precondition_ok() const { return precondition_ok_; }

private:
    static HeightEncoding encoding_from_env();

    origamiGraph graph_;
    HeightEncoding encoding_ = HeightEncoding::kInteger;
    std::vector<char> assignment_;
    std::string message_;
    bool precondition_ok_ = true;
};

} // namespace foldability
