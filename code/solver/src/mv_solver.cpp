#include "mv_solver.hpp"

#include "local_rules.hpp"

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <iostream>
#include <stdexcept>
#include <string>
#include <utility>

// ---------------------------------------------------------------------------
// Construction: the class simply copies the pattern main() already prepared
// (local_edges in CCW order and local_angles filled in), including the corner
// count that now lives in the graph.
// ---------------------------------------------------------------------------
MVAssignmentSolver::MVAssignmentSolver(const origamiGraph& graph)
    : graph_(graph),
      num_points_(static_cast<int>(graph_.points.size())),
      num_edges_(static_cast<int>(graph_.edges.size())),
      num_corners_(graph_.num_corners()) {
    // Configuration error, not a property of a single vertex: fail loudly
    // instead of silently encoding the wrong side of the theorem.
    if (num_corners_ < kMinCorners) {
        std::cerr << "MVAssignmentSolver: a crease pattern needs at least "
                  << kMinCorners << " corners, got " << num_corners_ << ".\n";
        throw std::invalid_argument("MVAssignmentSolver: num_corners < kMinCorners");
    }
}

// ---------------------------------------------------------------------------
// Decides the MV assignment.
//
// Returns true when the instance is satisfiable. `assignment_` then holds one
// character per edge -- 'M' (mountain) or 'V' (valley) -- and is left as a
// single-element vector {'U'} otherwise: UNSAT means the crease pattern has no
// valid assignment, UNKNOWN means the solver could not decide. Callers must
// check solve()'s return value (or assignment().size() == num_edges()) before
// indexing into it.
// ---------------------------------------------------------------------------
// (has_odd_interior_vertex now lives in local_rules.hpp)

bool MVAssignmentSolver::solve()
{
    assignment_.clear();

    // An interior vertex with an odd number of creases is not flat-foldable.
    // Reject it explicitly instead of silently relaxing it to the boundary rule.
    int bad_id = -1;
    int bad_deg = 0;
    if (has_odd_interior_vertex(graph_, bad_id, bad_deg)) {
        std::cerr << "UNSAT: interior vertex " << bad_id << " has an ODD number of "
                  << "creases (" << bad_deg << "); an interior vertex of a flat fold "
                  << "always has even degree, so this pattern cannot fold flat.\n";
        assignment_.push_back('U');
        return false;
    }

    // Kawasaki-Justin is decided in C++ and NOT asserted in the solver: the
    // angles are constants of the input, known before any search starts, so a
    // violation means "no MV assignment exists" for any solver.
    //
    // Deciding it here instead of asserting a constant `false` in cvc5 gives a
    // diagnostic naming the offending vertex, avoids building an instance that
    // is doomed anyway, and keeps floating point arithmetic out of the term.
    if (!verify_kawasaki()) {
        std::cerr << "UNSAT: Kawasaki-Justin fails, no MV assignment can fold "
                     "this pattern flat.\n";
        assignment_.push_back('U');
        return false;
    }

    cvc5::TermManager tm;
    cvc5::Solver solver(tm);
    solver.setOption("produce-models", "true");

    // x_e == true  <=>  edge e is mountain(M)
    std::vector<cvc5::Term> x(num_edges_);
    for (int i = 0; i < num_edges_; i++)
        x[i] = tm.mkConst(tm.getBooleanSort(), "x" + std::to_string(i));

    // First property being verified is Maekawa ||V| - |M|| = 2: one call per
    // vertex.
    for (const point& pt : graph_.points)
        assert_maekawa(solver, tm, x, pt);

    // Then sum En must be 360: Kawasaki is decided statically, in
    // verify_kawasaki() above, so there is nothing left to assert for it.

    // Big little big lemma (uses the angles): one call per vertex.
    for (const point& pt : graph_.points)
        assert_big_little_big(solver, tm, x, pt);

    cvc5::Result res = solver.checkSat();
    if (!res.isSat()) {
        // 'U' marks "no usable assignment". UNSAT means the pattern cannot be
        // folded flat at every vertex; UNKNOWN means the solver gave up
        // (timeout / incomplete theory combination).
        std::cerr << (res.isUnsat()
                          ? "UNSAT: no valid MV assignment exists.\n"
                          : "UNKNOWN: the solver could not decide.\n");
        assignment_.push_back('U');
        return false;
    }

    assignment_.resize(num_edges_);
    for (int i = 0; i < num_edges_; i++) {
        // getBooleanValue() reads the truth value out of the model; comparing
        // Terms with == would test structural equality of expressions instead.
        assignment_[i] = solver.getValue(x[i]).getBooleanValue() ? 'M' : 'V';
    }
    return true;
}

// ---------------------------------------------------------------------------
// Independent check of a finished assignment.
//
// The encoder is easy to get wrong, so the model is re-verified in plain C++
// from the 'M' / 'V' characters instead of trusting the solver. Silent when the
// assignment is valid; reports the offending vertices on stderr and returns
// false otherwise.
// ---------------------------------------------------------------------------
bool MVAssignmentSolver::validate_assignment() const
{
    if (assignment_.size() != static_cast<std::size_t>(num_edges_)) {
        std::cerr << "validate_assignment: expected " << num_edges_
                  << " assignment(s), got " << assignment_.size() << ".\n";
        return false;
    }

    bool ok = true;
    const double boundary_eps = kBoundaryEpsFactor * graph_.paper_scale();

    for (const point& pt : graph_.points) {
        const int deg = static_cast<int>(pt.local_edges.size());
        if (deg == 0)
            continue;

        int mountains = 0;
        int valleys = 0;
        for (int id : pt.local_edges) {
            if (id < 0 || id >= static_cast<int>(assignment_.size())) {
                std::cerr << "validate_assignment: edge " << id
                          << " has no type in the assignment.\n";
                return false;
            }
            (assignment_[id] == 'M' ? mountains : valleys)++;
        }

        // Boundary-ness comes from the per-point flag (corners plus the points
        // created by extend_edges) OR from the geometry (a point lying on the
        // outline). An interior vertex MUST have even degree.
        const bool on_boundary = graph_.is_boundary_point(pt.id) ||
                                 graph_.point_on_boundary(pt, boundary_eps);
        if (!on_boundary && deg % 2 != 0) {
            std::cerr << "validate_assignment: interior vertex " << pt.id
                      << " has odd degree " << deg << " (cannot fold flat).\n";
            return false;
        }
        const bool is_boundary = on_boundary;
        if (is_boundary && deg % 2 == 0)
            continue; // skipped by the encoding as well

        const int k = is_boundary ? 1 : 2;
        const int diff = mountains - valleys;
        const bool vacuous = (deg - k) / 2 <= 0 && (deg + k) / 2 >= deg;
        const bool good = vacuous || std::abs(diff) == k;

        if (!good) {
            std::cerr << "Maekawa-Justin violated at point " << pt.id << " (d=" << deg
                      << (is_boundary ? ", boundary" : ", interior") << "): "
                      << mountains << "M " << valleys << "V -> |M|-|V| = " << diff
                      << ", expected " << k << ".\n";
            std::cerr << "  (the paper boundary takes the missing angle, so its rule is "
                         "||M|-|V|| = 1; interior vertices need 2)\n";
        }

        ok = ok && good;
    }

    return ok;
}

// ---------------------------------------------------------------------------
// Static check of the Kawasaki-Justin theorem; see the declaration in
// mv_solver.hpp for the reasoning (sum of every other gap = pi at even-degree
// vertices).
// ---------------------------------------------------------------------------
bool MVAssignmentSolver::verify_kawasaki(double eps) const
{
    // How many offenders get a detailed line before the list is truncated: a
    // broken pattern can have hundreds of them.
    constexpr int kMaxReported = 8;

    bool all_ok = true;
    int offenders = 0;

    for (const point& pt : graph_.points) {
        const int deg = static_cast<int>(pt.local_angles.size());

        // Degree < 2 has no alternating sum; odd degree is a boundary vertex
        // whose exterior (paper) angle is not represented in the graph.
        if (deg < 2 || deg % 2 != 0)
            continue;

        // A vertex on the paper outline has only part of its neighbourhood
        // occupied by paper, so Kawasaki's closing condition does not apply
        // (e.g. two corner ears sharing a point on the bottom edge fold flat).
        if (on_paper_boundary(graph_, pt))
            continue;

        double alternate = 0.0;
        for (int i = 0; i < deg; i += 2)
            alternate += pt.local_angles[i];

        if (std::abs(alternate - PI) <= eps)
            continue;

        all_ok = false;

        if (offenders++ < kMaxReported) {
            std::cerr << "Kawasaki violated at point " << pt.id
                      << ": sum of alternate angles = " << alternate * 180.0 / PI
                      << " deg, expected 180 deg (deviation "
                      << (alternate - PI) * 180.0 / PI << " deg).\n";
        }
    }

    if (offenders > kMaxReported)
        std::cerr << "  ... and " << (offenders - kMaxReported)
                  << " more vertex(es) violate Kawasaki-Justin.\n";

    return all_ok;
}

// ---------------------------------------------------------------------------
// Maekawa-Justin at one vertex; see the declaration in mv_solver.hpp.
// ---------------------------------------------------------------------------
void MVAssignmentSolver::assert_maekawa(cvc5::Solver& solver,
                                        cvc5::TermManager& tm,
                                        const std::vector<cvc5::Term>& x,
                                        const point& pt) const
{
    const int deg = static_cast<int>(pt.local_edges.size());
    if (deg == 0)
        return;

    // The graph carries the boundary information per point (corners, plus the
    // points created by extend_edges) or the point lies on the outline. Odd
    // INTERIOR vertices are rejected before this runs (has_odd_interior_vertex),
    // so any odd-degree vertex reaching here is a genuine boundary vertex.
    const double eps = kBoundaryEpsFactor * graph_.paper_scale();
    const bool on_paper_boundary = graph_.is_boundary_point(pt.id) ||
                                   graph_.point_on_boundary(pt, eps);
    const bool is_boundary = on_paper_boundary;

    // A boundary vertex with even degree has part of its neighbourhood outside
    // the paper (e.g. two ears meeting on an edge); the paper angle there is
    // unknown, so there is no sound Maekawa count to assert. Skipping is the
    // normal, supported behaviour -- not an error.
    if (is_boundary && deg % 2 == 0)
        return;

    // |M| = (d - k) / 2 or |M| = (d + k) / 2, with k = 1 on the boundary and
    // k = 2 in the interior. Parity above guarantees these are integers.
    const int k = is_boundary ? 1 : 2;
    const int low = (deg - k) / 2;
    const int high = (deg + k) / 2;

    // Degree 1 corners satisfy ||M| - |V|| = 1 for free, so the disjunction
    // below would be a tautology; skip it instead of feeding the solver junk.
    if (low <= 0 && high >= deg)
        return;

    // count = sum of ite(x_e, 1, 0) over the incident edges (integer term).
    cvc5::Term zero = tm.mkInteger(0);
    cvc5::Term one = tm.mkInteger(1);

    std::vector<cvc5::Term> parts;
    parts.reserve(deg);
    for (int id : pt.local_edges)
        parts.push_back(tm.mkTerm(cvc5::Kind::ITE,
                                  std::vector<cvc5::Term>{x[id], one, zero}));

    cvc5::Term count = tm.mkTerm(cvc5::Kind::ADD, parts);

    cvc5::Term low_ok = tm.mkTerm(cvc5::Kind::EQUAL,
                                  std::vector<cvc5::Term>{count, tm.mkInteger(low)});
    cvc5::Term high_ok = tm.mkTerm(cvc5::Kind::EQUAL,
                                   std::vector<cvc5::Term>{count, tm.mkInteger(high)});

    solver.assertFormula(
        tm.mkTerm(cvc5::Kind::OR, std::vector<cvc5::Term>{low_ok, high_ok}));
}

// ---------------------------------------------------------------------------
// Big-Little-Big at one vertex; see the declaration in mv_solver.hpp.
// ---------------------------------------------------------------------------
void MVAssignmentSolver::assert_big_little_big(cvc5::Solver& solver,
                                               cvc5::TermManager& tm,
                                               const std::vector<cvc5::Term>& x,
                                               const point& pt) const
{
    const int deg = static_cast<int>(pt.local_angles.size());

    // A triple of gaps only makes sense from degree 3 on.
    if (deg < 3)
        return;

    for (int j = 0; j < deg; j++) {

        // Logic for protecting going over the limits
        const int prev = (j + deg - 1) % deg;
        const int next = (j + 1) % deg;

        // "Little" gap: STRICTLY smaller than both neighbours. Equality is not
        // a local minimum in the lemma ("smaller than the angles on either
        // side"), and treating it as one is wrong: four equal 90 deg gaps (a
        // plain cross) would then be forced to alternate, i.e. 2M2V, which
        // contradicts Maekawa (3M1V) even though the cross does fold flat.
        if (!(pt.local_angles[j] < pt.local_angles[prev] &&
              pt.local_angles[j] < pt.local_angles[next]))
            continue;

        // local_angles[j] is the gap between local_edges[j] and
        // local_edges[(j + 1) % deg], so those two edges are the ones bounding
        // the little gap.
        const int id_next = pt.local_edges[next];
        const int id_cur = pt.local_edges[j];

        // Degenerate input (the same edge on both sides of the gap): the clause
        // would relate a literal to itself and could make an otherwise
        // satisfiable pattern UNSAT. Skip instead of asserting nonsense.
        if (id_cur == id_next)
            continue;

        // Big-Little-Big (Justin): exactly one of the two creases bounding the
        // little gap is a mountain and the other a valley, i.e. x_cur !=
        // x_next. The lemma is unconditional -- the fold types of the rest of
        // the fan play no role.
        solver.assertFormula(
            tm.mkTerm(cvc5::Kind::NOT,
                      std::vector<cvc5::Term>{
                          tm.mkTerm(cvc5::Kind::EQUAL,
                                    std::vector<cvc5::Term>{x[id_cur], x[id_next]})}));
    }
}

// ---------------------------------------------------------------------------
// MVEnumerator: incremental MV-assignment enumeration with blocking clauses.
//
// The encoding is the same as MVAssignmentSolver::solve() (Kawasaki decided in
// plain C++, Maekawa-Justin and Big-Little-Big asserted over the crease
// booleans), but the cvc5 instance stays alive so a forbidden assignment can be
// excluded and the solver asked again without rebuilding the instance.
// (The shared local rules now live in local_rules.hpp, included above.)
// ---------------------------------------------------------------------------

MVEnumerator::MVEnumerator(const origamiGraph& graph)
    : graph_(graph),
      num_edges_(static_cast<int>(graph_.edges.size())),
      kawasaki_ok_(kawasaki_ok(graph_)),
      solver_(tm_) {
    int bad_id = -1;
    int bad_deg = 0;
    odd_interior_ = has_odd_interior_vertex(graph_, bad_id, bad_deg);
}

void MVEnumerator::ensure_initialized() {
    if (initialized_)
        return;
    initialized_ = true;
    assignment_.clear();

    if (!kawasaki_ok_) {
        std::cerr << "UNSAT: Kawasaki-Justin fails, no MV assignment can fold "
                     "this pattern flat.\n";
        assignment_.push_back('U');
        return;
    }
    if (odd_interior_) {
        std::cerr << "UNSAT: an interior vertex has an ODD number of creases; "
                     "it cannot fold flat.\n";
        assignment_.push_back('U');
        return;
    }

    solver_.setOption("produce-models", "true");

    x_.resize(num_edges_);
    for (int i = 0; i < num_edges_; i++)
        x_[static_cast<std::size_t>(i)] =
            tm_.mkConst(tm_.getBooleanSort(), "y" + std::to_string(i));

    for (const point& pt : graph_.points)
        assert_maekawa(solver_, tm_, x_, pt, graph_);
    for (const point& pt : graph_.points)
        assert_big_little_big(solver_, tm_, x_, pt);
}

bool MVEnumerator::next() {
    ensure_initialized();
    if (!kawasaki_ok_ || odd_interior_)
        return false;

    cvc5::Result res = solver_.checkSat();
    if (!res.isSat()) {
        std::cerr << (res.isUnsat()
                          ? "UNSAT: no further MV assignment exists.\n"
                          : "UNKNOWN: the solver could not decide.\n");
        assignment_.clear();
        assignment_.push_back('U');
        return false;
    }

    assignment_.resize(num_edges_);
    for (int i = 0; i < num_edges_; i++) {
        assignment_[static_cast<std::size_t>(i)] =
            solver_.getValue(x_[static_cast<std::size_t>(i)]).getBooleanValue()
                ? 'M'
                : 'V';
    }
    return true;
}

void MVEnumerator::block_last() {
    if (!initialized_)
        return;
    if (assignment_.size() != static_cast<std::size_t>(num_edges_))
        return;

    // Forbid exactly this assignment:  OR_e  (x_e != value_e).
    std::vector<cvc5::Term> lits;
    lits.reserve(num_edges_);
    for (int i = 0; i < num_edges_; i++) {
        cvc5::Term value = tm_.mkBoolean(assignment_[static_cast<std::size_t>(i)] == 'M');
        cvc5::Term eq = tm_.mkTerm(cvc5::Kind::EQUAL,
                                   std::vector<cvc5::Term>{x_[static_cast<std::size_t>(i)],
                                                           value});
        lits.push_back(
            tm_.mkTerm(cvc5::Kind::NOT, std::vector<cvc5::Term>{eq}));
    }

    if (lits.empty())
        return;
    if (lits.size() == 1) {
        solver_.assertFormula(lits.front());
    } else {
        solver_.assertFormula(tm_.mkTerm(cvc5::Kind::OR, lits));
    }
}

void MVEnumerator::block_cycle(const std::vector<int>& crease_ids,
                               const std::vector<char>& current) {
    if (!initialized_)
        return;
    if (current.size() != static_cast<std::size_t>(num_edges_)) {
        block_last();
        return;
    }

    // Deduplicate and keep only valid edge ids (indexing x_ with an id that is
    // out of range would be undefined behaviour).
    std::vector<int> ids;
    ids.reserve(crease_ids.size());
    for (int e : crease_ids) {
        if (e < 0 || e >= num_edges_)
            continue;
        if (std::find(ids.begin(), ids.end(), e) == ids.end())
            ids.push_back(e);
    }

    // No cycle crease: nothing smarter than the full blocking clause.
    if (ids.empty()) {
        block_last();
        return;
    }

    // Learned clause: OR_{e in ids} (x_e != (current[e] == 'M')).
    // `current[e] == 'M'` means the boolean true, so the literal is NOT x_e;
    // `current[e] == 'V'` means false, so the literal is x_e.
    std::vector<cvc5::Term> lits;
    lits.reserve(ids.size());
    for (int e : ids) {
        cvc5::Term value = tm_.mkBoolean(current[static_cast<std::size_t>(e)] == 'M');
        cvc5::Term eq = tm_.mkTerm(
            cvc5::Kind::EQUAL,
            std::vector<cvc5::Term>{x_[static_cast<std::size_t>(e)], value});
        lits.push_back(
            tm_.mkTerm(cvc5::Kind::NOT, std::vector<cvc5::Term>{eq}));
    }

    if (lits.size() == 1) {
        solver_.assertFormula(lits.front());
    } else {
        solver_.assertFormula(tm_.mkTerm(cvc5::Kind::OR, lits));
    }
}
