# Determining Satisfiability and Point Flat-Foldability of Origami Crease Patterns with SAT Solvers

**Course:** DCC831 Theory and Practice of SMT Solving 2026.2  
**Author:** Túlio Faustino Simões de Sousa

## Overview

The proposed project is to, given a crease pattern, determine, if satisfiable, an assignment of how the folds have to be arranged.

In origami, there are two types of folds, mountain folds (M) and valley folds (V). The set of points (P) and the set of edges (e). The edge becomes a fold once we assign a type of fold to it, be it mountain or valley.

A crease pattern is a plane, usually a square paper that has points and lines that go from point to point, and, given the assignment as said before, can be folded, ideally to a flat state.

The precise definition of everything I say briefly in here is in the literature and will be included in the final presentation and documentation.

## The Math Behind It

The interesting part of this is that the foldability of a point is decidable. That is, there is a set of rules that the folds that go through a point have to follow. Thus, there are assignments for the edges (which we, initially, do not know what type of fold they are) to make the crease be foldable.

The three verifying basis for deciding the foldability of a point are the following:

1. The sum of the angles between the folds must be $\pi$.
2. In a given point P, for every edge that goes through it, being V the set of valley fold edges and M the set of mountain fold edges, we have that:
   $$||V| - |M|| = 2$$
3. For every trio of consecutive edges, being $\alpha_{i}$ the angle between $e_{i}$ and $e_{i+1}$, we have:
   $$((\alpha_{i} < \alpha_{i-1}) \wedge (\alpha_{i} < \alpha_{i+1})) \rightarrow (e_{i} = \neg e_{i+1})$$

That is, if the angle between $e_{i}$ and the next edge is strictly smaller than the angle from the last edge to $e_{i}$ and strictly smaller than the angle from the next edge to its next edge, then exactly one of the two edges bounding it must be a mountain and the other a valley.

The comparison is strict on purpose: an angle that is *equal* to its neighbours is not a local minimum, so it triggers nothing. With `<=` the four equal 90° gaps of a plain cross would be forced to alternate ($2M\,2V$), contradicting Maekawa ($3M\,1V$) even though that cross does fold flat. The same holds for the conclusion: the lemma mentions only the two creases bounding the little angle, so it is asserted unconditionally — guarding it with "only if some other pair of creases has the same type" leaves the encoding too weak and accepts assignments that do not fold.

These sets of rules are known as Maekawa-Justin, Kawasaki-Justin and the big-little-big lemma.

## Project Scope

The more conservative proposing of this project is to create a framework, for any given crease pattern, to produce an assignment that satisfies the rules explained above of mountain and valley folds. To do this, I intend to use already established SAT solvers such as CVC5. I am yet to familiarize myself with actually using one.

## Current progress:

The program already reads a crease pattern described as a graph and prepares the geometric data
that the SAT encoding will need. The MV assignment itself is still a placeholder.

### 1. Input

The input is a plain text file describing a graph (see `test_files/graph.in`): the first line holds
the number of corners followed by the number of points, then one `x y` line per point, then the
number of edges, and finally one `u v` line per edge, where `u` and `v` are point indices. The
corners are the points that define the paper boundary and are taken to be the first points of the
file; there must be at least 3 of them and at most as many as there are points.

The corners are also copied into their own vector (`corners`) and, **only there**, the outline is
checked against the rule below. Ordering the outline is the responsibility of whoever generates the
crease pattern: the program never reorders it, it just reports the problem and exits with status 1.

- the corners must be listed **counter-clockwise**;
- the first corner must be the **lowest** one (it is the base of every angle) and, on a height tie,
  the **leftmost** one wins.

The `test_files/graph.in` file looks like this:

```
4 9
0 0
100 0
100 100
0 100
50 50
20 50
80 50
50 20
50 80
12
5 4
6 4
7 4
8 4
4 0
4 1
4 3
4 2
6 7
5 8
5 7
6 8
```

Once the pattern is read the program waits for a command typed on the terminal (the input comes
from the redirect, so the commands are read from `/dev/tty`): `solve` runs everything described
below, `help` lists the commands and `quit` (or Ctrl-D) leaves. The line you type is prefixed with
`> `, and the exit code of the process is the status of the last `solve`. With no terminal attached
(scripts, CI) the pattern is solved immediately, as before.

### 2. What is done with it

For every point, the program (`origamiGraph::fix()`, which calls the two methods below)

1. **collects the incident edges** into `p.local_edges` (an edge id is pushed into the list of both
   of its endpoints);
2. **sorts those edges counter-clockwise** around the point, starting from the positive x axis
   (`origamiGraph::ccw_sort_point_edges`), so `p.local_edges[k]` is the k-th edge of that point in CCW order;
3. **computes the angle between consecutive edges** (`origamiGraph::find_angles`): `p.local_angles[k]` is the CCW
   angle from `p.local_edges[k]` to the next one, so the gaps around a point always add up to
   $2\pi$. These are exactly the angles that the Kawasaki-Justin theorem needs.

The program then writes the pattern to `plot/instructions/*.txt`, and
`plot_generator/scripts/graph_plotter.py`
renders it into `plot/img/*.png` (see `comp_run_instructions.txt` for the commands).

Every edge of a freshly read pattern starts with the base type `'0'` (plain crease, no fold
assigned yet), so that the whole pipeline has something to draw; the SAT encoding writes the
actual `'M'`/`'V'` assignment to `sort.txt`.

### 3. How the output shows each assignment

An edge of the output is written as `<u> <v> <type>`, where `<type>` is `'0'` (no fold yet), `'M'`
(mountain) or `'V'` (valley). The plotter translates that third column into a visual style:

| type | meaning | style |
|------|---------|-------|
| `0`  | plain crease / unassigned | black solid line |
| `M`  | mountain fold | red solid line |
| `V`  | valley fold | dark blue dashed line |

So once the solver fills in the `M`/`V` column, the picture becomes the MV assignment itself:

![Crease pattern with the (placeholder) assignment](plot/img/origami.png)

*`plot/img/origami.png` — the crease pattern as the program outputs it today. The fold type of
each edge is read from the third column of the output file and translated into the styles above
(here the types are still the placeholder `0`/`M`/`V` cycle, not a valid assignment).*

### 4. Checking the counter-clockwise ordering

To make sure the CCW sort is right, every point is dumped with its `p.local_edges` in the current
order. In the figure below each edge is drawn once with its own color (so the same crease has the
same color seen from both of its endpoints), and the order index of an edge is written next to the
vertex that owns that ordering:

![Counter-clockwise ordering of the edges around every point](plot/img/ccw_test.png)

*`plot/img/ccw_test.png` — the sequence `p.local_edges[0], p.local_edges[1], ...` for all points.
Reading the numbers around a vertex should follow the counter-clockwise direction.*

### 5. Checking the angles

The same picture can also show the local angles. They are written in degrees, alternating black and
red, and each one is drawn as an arc swept counter-clockwise from one edge to the next (the arc of
a reflex gap, above 180°, wraps around the outside of the vertex):

![Angles between consecutive edges](plot/img/ccw_test_angles.png)

*`plot/img/ccw_test_angles.png` — the gaps `p.local_angles` of every point. Each arc ends with a
small arrow showing the counter-clockwise direction, and the gaps of a point sum to $2\pi$.*

### 6. Extending the creases to the paper border

`extend <src> [dst]` copies the pattern into a new named graph `<dst>` (default `<src>_extended`)
and extends every edge along its own line until it hits the paper outline, creating the new points
and edges that the crease pattern was missing. The new edges use the same base type `'0'` as the
input edges (the extension has no fold assigned yet). The outline itself is never stored as a
crease: the segments between consecutive corners are built only to detect the hit.

Two details matter here. First, the intersection is computed in floating point and may land a hair
outside the paper, so the stored point is nudged slightly *inside* the border (by a fraction of the
geometric tolerance) and is marked as a boundary point. Second, when the hit lands on a corner (or
on a point created by a previous extension) the existing vertex is reused instead of creating a
nearly duplicate one. An endpoint whose crease already continues collinearly from the same vertex
is not extended again, which would otherwise add a second, overlapping crease.

The graph carries a per-point boundary flag (`origamiGraph::point_is_normal`: `1` = normal, `0` =
on the paper boundary) with one entry per point id, because the old positional rule "id <
num_corners" is no longer enough once there are new points on the border. The solver uses it for
the Maekawa-Justin count: an even-degree boundary vertex is skipped (its paper angle is not in the
graph), while odd-degree vertices keep the $|M|-|V| = 1$ boundary rule.

### 7. Collisions: crossing creases and T-junctions

The graph format assumes that every crease starts and ends at a point that is given in the input.
That is not general enough: two creases that cross in their interiors create a vertex (and four
new angles) that does not exist in the input, and a crease that ends in the middle of another one
does the same with three angles. Such a place has to become a vertex, otherwise the foldability
rules are applied to the wrong set of angles. The command

```
intersections <src> [dst]
```

copies `<src>` into a new graph `<dst>` (default `<src>_intersections`) with every collision
resolved: the crossing becomes a vertex, both creases are split there, and the incidence lists and
the local angles are recomputed. The result is a new graph, so `<src>` is never modified.

Three collision classes are handled:

* **Proper crossing** — the two creases cross in their interiors. A vertex is created and the two
  edges become four.
* **T-junction** — an existing point lies on the interior of another edge (within the tolerance).
  The edge is split at that point; no new vertex is created.
* **Collinear overlap** — two creases lie on top of each other, fully or partially. The pattern is
  **rejected**: merging the overlap into one crease would silently delete input, and keeping both
  would put two coincident creases in the same counter-clockwise fan and break
  Maekawa/Kawasaki. The command reports the offending edges and creates no graph.

The comparison is done with a tolerance that only covers floating point arithmetic — including the
decimal rounding already present in the input coordinates — and never a "geometric fuzz": it is
`1e-12 × paper_scale()` (about `1.4e-10` for a 100×100 sheet), and along an edge it becomes
`eps / |edge|`. Everything closer than that is the same point, everything farther apart is a real
feature. Concretely:

* every candidate coordinate goes through a point index, so a crossing that lands on an existing
  vertex reuses it instead of creating a near-duplicate one;
* two input points closer than the tolerance are merged while the graph is copied;
* an intersection whose position is ill-conditioned (`|cross| · |edge| <= eps`, i.e. nearly
  parallel lines, where the computed point moves by more than the tolerance) is not invented as a
  crossing and is left to the collinear/T-junction rules;
* segments shorter than the tolerance, duplicate edges and self loops are dropped.

The scan uses an AABB tree as broad phase, so only segments whose boxes overlap are compared; the
cost is `O(E log E + V log E + C₁ + C₂ + K log K)` (candidate pairs `C`, split events `K`) and
falls back to the plain `O(E²)` brute force for degenerately clustered input. Running the command
on its own output reports zero collisions, and the crease pattern read by `graph.in` really does
cross itself: four proper crossings at `(35,35)`, `(65,35)`, `(35,65)` and `(65,65)` turn its 9
points / 12 edges into 13 points / 20 edges.

Because extending a crease to the border can create new crossings, the recommended order is

```
insert g pattern.in
intersections g g_planar
extend g_planar g_full
intersections g_full g_ready
mv_solve g_ready
```

and the command prints what it did:

```
Collision scan (tolerance 1.41421e-10): 4 crossing(s), 0 T-junction(s), 4 new point(s), 8 edge(s) split.
Graph 'g_intersections': 13 points (4 on the paper boundary), 20 edges.
```

Interior vertices left with an **odd** number of creases (which is what a T-junction produces when the
crease really does end inside the paper) cannot fold flat: at an interior vertex the creases pair up, so the
degree must be even. `intersections` prints a warning, and `mv_solve` / `fold_test` reject such a pattern
as **UNSAT** (with a message naming the offending vertex) instead of silently accepting it. To turn a
dangling crease into a valid one, run `extend` so it reaches the paper border. An MV assignment is not
carried over: splitting changes the number of edges, so `mv_solve` has to run again.

## 8. Global flat-foldability (faces + layers)

Local rules (Maekawa / Kawasaki / Big-Little-Big) are necessary but **not sufficient**: a pattern can satisfy
them at every vertex and still not fold flat as a whole. `fold_test` decides the **global** question on a
planarized pattern (run the `intersections → extend → intersections` pipeline first). The test is the
standard layer-ordering algorithm, implemented in `code/foldability/`:

1. **Faces** (`face_graph`, DCEL). Half-edges are built from the creases plus the paper outline (the
   outline is subdivided at every graph point lying on it). Interior faces are traversed counter-clockwise,
   the exterior face clockwise, and the Euler formula `F = E - V + 2` is checked.
2. **Folded isometries.** A BFS over the dual graph (face adjacency by creases) composes the reflection
   across each crease, giving every face its folded position.
3. **Layer order.** Each crease induces a direction between its two faces (mountain: right face below
   left; valley: left below right). The resulting directed graph must be **acyclic**; a cycle means the
   layer order is contradictory, i.e. the pattern cannot fold flat.

The M/V letters are relative to the crease direction `u → v` reported for each crease. The labels
reported by `--solve-json`, `export` and `print sort`/`fold` use exactly this same convention as the
layer-order graph above, so a reported `creases[].type` and the reported face `layer`s are always mutually
consistent.

```
insert g pattern.in
intersections g g_planar
extend g_planar g_full
intersections g_full g_ready
mv_solve g_ready
fold_test g_ready [max_iters] [learn 0|1] [engine cegar|mono]  # 0 FOLDABLE / 2 exhausted/UNSAT
print fold g_ready                                             # faces + layer indices; conflicting creases highlighted (orange)
```

`fold_test` supports two global engines:
- **`cegar`** *(default)* — incremental **CEGAR** loop over `MVEnumerator` (see [documentation/cegar-approach.md](documentation/cegar-approach.md) and [documentation/global-flat-foldability.md](documentation/global-flat-foldability.md)): tests each locally valid MV assignment and, when a layer-ordering cycle is found, blocks only the creases on the cycle (`block_cycle`, `learn = 1`, default) — pruning all assignments that repeat the same cycle — or falls back to blocking the full assignment (`block_last`, `learn = 0`) as a baseline, up to `max_iters`.
- **`mono`** — monolithic SMT encoding (`GlobalFoldSolver`, see [documentation/monolithic-encoding.md](documentation/monolithic-encoding.md)): encodes both crease booleans $x_e$ and face layer heights $h_f$ in a single `cvc5` `checkSat()` call, eliminating the enumeration loop. Supports `GFP_ENCODING=int|real|real_sym` (default `int`) and optional `GFP_UNSAT_CORE=1` conflict reporting on `stderr`.

In batch JSON mode:

```
./bin/main --solve-json <file.in> --mode global [--engine cegar|mono] [--max-iters N] [--no-learn]
```

`fold_check <name> <MV-string>` runs the same test on one fixed assignment (useful for diagnostics). An **interior vertex of odd degree** (for example a single central point with 7 creases and 4 mountains / 3 valleys) cannot fold flat and is reported as UNSAT.

## Motivation & Challenges

Why am I doing this? Well, first of all, I am an origami artist! Most origami software out there is built to design models from scratch. They already follow the rules by default because making a pattern that cannot be folded does not make much sense. But especially nowadays, in the age of AI slop, I think it is super important to have a tool that can verify if a generated pattern is actually foldable. Trust me, AI is terrible at designing origami and it is flooding places like Pinterest with fake, impossible patterns.

The biggest challenge here is finding a proof. Even if we can assign mountain and valley folds (what I call an MV assignment) and prove that a single point can fold flat, proving that the *entire* model folds flat is a hard combinatorial problem. The `fold_test` command now decides this **global** question for the planarized patterns it is given (faces + layer ordering + acyclicity, with an SMT loop over the MV assignments), so the local rules are no longer the end of the story.

Having said that, for the more ambitious part of this project, I want to see if a pattern can be achieved through purely geometric folds, starting just from the four corners of the paper. I will be diving into Martin's (1998) work and other literature to figure out how to reverse engineer the pattern and find its proof. 

## References

I will be studying these papers to better understand the operations and how to reverse the pattern to find its proof. More will be added later!

* Alperin. "A mathematical theory of origami construction and numbers"
* Martin. "Geometric Constructions"
* Alperin and Lang. "One-, two-, and multi-fold origami axioms"
* Ida. "Computational Origami Construction as Constraint Solving and Rewriting"
* Huzita. "Axiomatic Development of Origami Geometry"