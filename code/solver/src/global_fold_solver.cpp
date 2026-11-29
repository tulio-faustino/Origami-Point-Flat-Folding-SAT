#include "global_fold_solver.hpp"

#include <algorithm>
#include <cctype>
#include <cstddef>
#include <cstdlib>
#include <iostream>
#include <map>
#include <string>
#include <utility>
#include <vector>

#include <cvc5/cvc5.h>

#include "face_graph.hpp"
#include "local_rules.hpp"

namespace foldability {

namespace {

// Extracts every crease id referenced (as `x<id>`) by the formulas of an
// unsat core. The core is a set of asserted formulas, so this maps the core
// back to the creases whose booleans participate in the conflict -- for layer
// implications that is the crease itself, for Big-Little-Big it is the two
// creases of the violated gap, and for Maekawa it is every crease at the
// offending vertex.
std::vector<int> creases_in_core(const std::vector<cvc5::Term>& core) {
    std::vector<int> ids;
    for (const cvc5::Term& t : core) {
        const std::string s = t.toString();
        for (std::size_t i = 0; i + 1 < s.size(); ++i) {
            if (s[i] != 'x' ||
                !std::isdigit(static_cast<unsigned char>(s[i + 1])))
                continue;
            std::size_t j = i + 1;
            while (j < s.size() &&
                   std::isdigit(static_cast<unsigned char>(s[j])))
                ++j;
            ids.push_back(std::stoi(s.substr(i + 1, j - i - 1)));
            i = j - 1;
        }
    }
    std::sort(ids.begin(), ids.end());
    ids.erase(std::unique(ids.begin(), ids.end()), ids.end());
    return ids;
}

}  // namespace

HeightEncoding GlobalFoldSolver::encoding_from_env() {
    const char* env = std::getenv("GFP_ENCODING");
    if (env == nullptr)
        return HeightEncoding::kInteger;
    const std::string v(env);
    if (v == "real")
        return HeightEncoding::kRealEps;
    if (v == "real_sym" || v == "real-sym")
        return HeightEncoding::kRealEpsSym;
    return HeightEncoding::kInteger;
}

GlobalFoldSolver::GlobalFoldSolver(const origamiGraph& graph)
    : GlobalFoldSolver(graph, encoding_from_env()) {}

GlobalFoldSolver::GlobalFoldSolver(const origamiGraph& graph,
                                   HeightEncoding encoding)
    : graph_(graph), encoding_(encoding) {
    // Local preconditions are decided up front so a doomed pattern never
    // reaches the SMT solver (and the diagnostic names the offending vertex).
    int bad_id = -1;
    int bad_deg = 0;
    if (has_odd_interior_vertex(graph_, bad_id, bad_deg)) {
        message_ = "interior vertex " + std::to_string(bad_id) +
                   " has odd degree " + std::to_string(bad_deg) +
                   " (cannot fold flat)";
        precondition_ok_ = false;
        return;
    }
    if (!kawasaki_ok(graph_)) {
        message_ = "Kawasaki-Justin fails, no MV assignment can fold this "
                   "pattern flat";
        precondition_ok_ = false;
        return;
    }
}

bool GlobalFoldSolver::solve() {
    assignment_.clear();
    if (!precondition_ok_) {
        assignment_.push_back('U');
        return false;
    }

    // 1. Extract faces and relabel the interior ones 0..F-1 (the same pattern
    //    flat_fold_test uses).
    face_graph fg(graph_);
    if (!fg.valid()) {
        message_ = "face extraction failed: " + fg.error();
        assignment_.push_back('U');
        return false;
    }
    const int face_count = fg.num_interior_faces();
    if (face_count == 0) {
        message_ = "no interior faces found";
        assignment_.push_back('U');
        return false;
    }

    std::vector<int> relabel(fg.faces().size(), -1);
    int next = 0;
    for (const face& f : fg.faces()) {
        if (!f.exterior)
            relabel[static_cast<std::size_t>(f.id)] = next++;
    }

    // 2. Left/right face of each crease (relabelled). A half-edge with
    //    from == p1.id && to == p2.id is the crease oriented p1 -> p2, so its
    //    face is the LEFT face.
    std::map<int, std::pair<int, int>> crease_faces;
    for (const half_edge& h : fg.half_edges()) {
        if (h.crease_id < 0)
            continue;
        const edge& e = graph_.edges[static_cast<std::size_t>(h.crease_id)];
        if (h.from == e.p1.id && h.to == e.p2.id)
            crease_faces[h.crease_id].first = h.face;
        else
            crease_faces[h.crease_id].second = h.face;
    }

    const int num_edges = static_cast<int>(graph_.edges.size());
    std::vector<int> left_face(static_cast<std::size_t>(num_edges), -1);
    std::vector<int> right_face(static_cast<std::size_t>(num_edges), -1);
    for (const auto& [crease_id, lr] : crease_faces) {
        const int l = lr.first;
        const int r = lr.second;
        if (l < 0 || r < 0)
            continue;
        const int L = relabel[static_cast<std::size_t>(l)];
        const int R = relabel[static_cast<std::size_t>(r)];
        if (L < 0 || R < 0)
            continue;
        left_face[static_cast<std::size_t>(crease_id)] = L;
        right_face[static_cast<std::size_t>(crease_id)] = R;
    }

    // 3. SMT instance: one boolean x_e per edge and one height h_f per interior
    //    face. The height sort and strictness follow the selected encoding
    //    (S3): integers for the baseline, reals with a 1e-9 gap otherwise.
    cvc5::TermManager tm;
    cvc5::Solver solver(tm);
    solver.setOption("produce-models", "true");

    const bool use_real = encoding_ != HeightEncoding::kInteger;
    const bool want_core = std::getenv("GFP_UNSAT_CORE") != nullptr;
    if (want_core)
        solver.setOption("produce-unsat-cores", "true");

    const cvc5::Sort height_sort =
        use_real ? tm.getRealSort() : tm.getIntegerSort();

    cvc5::Term eps;
    if (use_real)
        eps = tm.mkReal(1, 1000000000);  // exactly 1e-9

    std::vector<cvc5::Term> x(static_cast<std::size_t>(num_edges));
    for (int i = 0; i < num_edges; i++)
        x[static_cast<std::size_t>(i)] =
            tm.mkConst(tm.getBooleanSort(), "x" + std::to_string(i));

    std::vector<cvc5::Term> h(static_cast<std::size_t>(face_count));
    for (int f = 0; f < face_count; f++)
        h[static_cast<std::size_t>(f)] =
            tm.mkConst(height_sort, "h" + std::to_string(f));

    // (c) symmetry break: the root interior face sits at height 0.
    if (encoding_ == HeightEncoding::kRealEpsSym) {
        const cvc5::Term zero = use_real ? tm.mkReal(0) : tm.mkInteger(0);
        solver.assertFormula(tm.mkTerm(
            cvc5::Kind::EQUAL,
            std::vector<cvc5::Term>{h[static_cast<std::size_t>(0)], zero}));
    }

    // Strict "a is below b": a < b for integers, a + 1e-9 < b for reals.
    auto below = [&](const cvc5::Term& a, const cvc5::Term& b) {
        if (!use_real)
            return tm.mkTerm(cvc5::Kind::LT, std::vector<cvc5::Term>{a, b});
        return tm.mkTerm(
            cvc5::Kind::LT,
            std::vector<cvc5::Term>{
                tm.mkTerm(cvc5::Kind::ADD, std::vector<cvc5::Term>{a, eps}),
                b});
    };

    // 4. Local rules over the crease booleans.
    for (const point& pt : graph_.points)
        assert_maekawa(solver, tm, x, pt, graph_);
    for (const point& pt : graph_.points)
        assert_big_little_big(solver, tm, x, pt);

    // 5. Layer constraints: M => h_L < h_R ; V => h_R < h_L. A crease touching
    //    the exterior has no usable interior face on one side and is skipped.
    for (int e = 0; e < num_edges; e++) {
        const int L = left_face[static_cast<std::size_t>(e)];
        const int R = right_face[static_cast<std::size_t>(e)];
        if (L < 0 || R < 0)
            continue;

        const cvc5::Term& xe = x[static_cast<std::size_t>(e)];
        const cvc5::Term& hL = h[static_cast<std::size_t>(L)];
        const cvc5::Term& hR = h[static_cast<std::size_t>(R)];

        const cvc5::Term m_impl = tm.mkTerm(
            cvc5::Kind::OR,
            std::vector<cvc5::Term>{
                tm.mkTerm(cvc5::Kind::NOT, std::vector<cvc5::Term>{xe}),
                below(hL, hR)});
        const cvc5::Term v_impl = tm.mkTerm(
            cvc5::Kind::OR,
            std::vector<cvc5::Term>{xe, below(hR, hL)});

        solver.assertFormula(m_impl);
        solver.assertFormula(v_impl);
    }

    // 6. Decide.
    cvc5::Result res = solver.checkSat();
    if (!res.isSat()) {
        message_ = "UNSAT (monolithic): no foldable MV assignment exists";
        if (want_core) {
            const std::vector<cvc5::Term> core = solver.getUnsatCore();
            const std::vector<int> conflicts = creases_in_core(core);
            std::cerr << "unsat-core: " << core.size()
                      << " assertion(s); " << conflicts.size()
                      << " conflicting crease(s):";
            for (int e : conflicts)
                std::cerr << ' ' << e;
            std::cerr << '\n';
        }
        assignment_.push_back('U');
        return false;
    }

    assignment_.resize(static_cast<std::size_t>(num_edges));
    for (int i = 0; i < num_edges; i++)
        assignment_[static_cast<std::size_t>(i)] =
            solver.getValue(x[static_cast<std::size_t>(i)]).getBooleanValue()
                ? 'M'
                : 'V';
    return true;
}

} // namespace foldability
