#pragma once

#include <cmath>
#include <iostream>
#include <vector>

#include <cvc5/cvc5.h>

#include "graph_types.hpp"

// ---------------------------------------------------------------------------
// Local flat-foldability rules, shared by every encoder.
//
// These are the geometric constraints that only depend on a single vertex of
// the crease pattern (plus the paper-boundary information the graph carries):
//   - Kawasaki-Justin (decided in plain C++, before any solver is built),
//   - the odd-interior-vertex rejection,
//   - Maekawa-Justin (asserted in the SMT solver over the crease booleans x_e),
//   - Big-Little-Big (asserted in the SMT solver over the crease booleans x_e).
//
// They are header-only so both the enumerating MV solver and the monolithic
// global solver can include them without introducing a link dependency.
// ---------------------------------------------------------------------------

// Tolerance (in RADIANS) for the static geometric checks. The gaps come from
// atan2() on doubles, so exact equality is never meaningful.
inline constexpr double kAngleEpsRad = 1e-9;

// A point lies on the paper boundary when it is flagged as such (corners and
// points created by edge extension) or lies geometrically on the outline.
//
// Boundary vertices only have part of their 360-degree neighbourhood occupied by
// paper (typically a half-plane), so a couple of creases that merely *meet* at a
// point on the edge -- e.g. two corner "ears" sharing a point of the bottom edge
// -- are perfectly foldable. The interior closure theorem (Kawasaki-Justin) does
// NOT apply there and must be skipped, otherwise such valid patterns are rejected.
inline bool on_paper_boundary(const origamiGraph& graph, const point& pt) {
    if (graph.is_boundary_point(pt.id))
        return true;
    const double eps = kBoundaryEpsFactor * graph.paper_scale();
    return graph.point_on_boundary(pt, eps);
}

// True when every evaluable vertex passes Kawasaki-Justin: the sum of every
// other gap equals pi. Offending vertices are reported on stderr (in degrees).
// Boundary vertices are exempt (see on_paper_boundary): their gap list runs
// through the exterior, where the closing condition has no meaning.
inline bool kawasaki_ok(const origamiGraph& graph) {
    constexpr int kMaxReported = 8;
    bool all_ok = true;
    int offenders = 0;

    for (const point& pt : graph.points) {
        const int deg = static_cast<int>(pt.local_angles.size());
        if (deg < 2 || deg % 2 != 0)
            continue;
        if (on_paper_boundary(graph, pt))
            continue;

        double alternate = 0.0;
        for (int i = 0; i < deg; i += 2)
            alternate += pt.local_angles[i];

        if (std::abs(alternate - PI) <= kAngleEpsRad)
            continue;

        all_ok = false;
        if (offenders++ < kMaxReported) {
            std::cerr << "Kawasaki violated at point " << pt.id
                      << ": sum of alternate angles = " << alternate * 180.0 / PI
                      << " deg, expected 180 deg.\n";
        }
    }
    if (offenders > kMaxReported)
        std::cerr << "  ... and " << (offenders - kMaxReported)
                  << " more vertex(es) violate Kawasaki-Justin.\n";

    return all_ok;
}

// True when some vertex is an INTERIOR vertex (not on the paper boundary, by
// flag OR geometrically) with an ODD number of creases. Such a vertex cannot
// fold flat: at an interior vertex the creases pair up, so the degree must be
// even. Catching it here turns a would-be bogus SAT (the old "odd degree =>
// treat as boundary" heuristic) into a sound UNSAT.
inline bool has_odd_interior_vertex(const origamiGraph& graph, int& bad_id, int& bad_deg) {
    const double eps = kBoundaryEpsFactor * graph.paper_scale();
    for (const point& pt : graph.points) {
        const int deg = static_cast<int>(pt.local_edges.size());
        if (deg == 0 || deg % 2 == 0)
            continue;
        if (graph.is_boundary_point(pt.id))
            continue;
        if (graph.point_on_boundary(pt, eps))
            continue;
        bad_id = pt.id;
        bad_deg = deg;
        return true;
    }
    return false;
}

// Maekawa-Justin at one vertex, asserted into the solver. With x_e == true
// meaning "edge e is a mountain fold", an interior vertex of even degree d must
// satisfy ||M| - |V|| = 2, i.e. |M| = (d - 2) / 2 or (d + 2) / 2; a boundary
// vertex of odd degree follows ||M| - |V|| = 1. Boundary vertices of even
// degree are skipped (their paper angle is not in the graph).
inline void assert_maekawa(cvc5::Solver& solver, cvc5::TermManager& tm,
                           const std::vector<cvc5::Term>& x,
                           const point& pt, const origamiGraph& graph) {
    const int deg = static_cast<int>(pt.local_edges.size());
    if (deg == 0)
        return;

    const bool on_paper_boundary = graph.is_boundary_point(pt.id);
    const bool is_boundary = on_paper_boundary || (deg % 2 != 0);

    // A boundary vertex with even degree carries part of its 360-degree
    // neighbourhood outside the paper (e.g. two ears meeting on an edge); the
    // graph does not know that exterior angle, so there is no sound Maekawa
    // count to assert here. Skipping is normal and not an error.
    if (is_boundary && deg % 2 == 0)
        return;

    const int k = is_boundary ? 1 : 2;
    const int low = (deg - k) / 2;
    const int high = (deg + k) / 2;

    if (low <= 0 && high >= deg)
        return;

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

// Big-Little-Big (Justin) at one vertex, asserted into the solver. For every
// gap that is STRICTLY smaller than both of its neighbours, exactly one of the
// two creases bounding it is a mountain and the other a valley, i.e.
// x_cur != x_next.
inline void assert_big_little_big(cvc5::Solver& solver, cvc5::TermManager& tm,
                                  const std::vector<cvc5::Term>& x,
                                  const point& pt) {
    const int deg = static_cast<int>(pt.local_angles.size());
    if (deg < 3)
        return;

    for (int j = 0; j < deg; j++) {
        const int prev = (j + deg - 1) % deg;
        const int next = (j + 1) % deg;

        if (!(pt.local_angles[j] < pt.local_angles[prev] &&
              pt.local_angles[j] < pt.local_angles[next]))
            continue;

        const int id_next = pt.local_edges[next];
        const int id_cur = pt.local_edges[j];
        if (id_cur == id_next)
            continue;

        solver.assertFormula(
            tm.mkTerm(cvc5::Kind::NOT,
                      std::vector<cvc5::Term>{
                          tm.mkTerm(cvc5::Kind::EQUAL,
                                    std::vector<cvc5::Term>{x[id_cur], x[id_next]})}));
    }
}
