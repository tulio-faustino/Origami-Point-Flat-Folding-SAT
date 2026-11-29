#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${ORIGAMI_TEST_PORT:-8765}"
BASE_URL="http://127.0.0.1:${PORT}"

python3 "${SCRIPT_DIR}/server.py" --host 127.0.0.1 --port "${PORT}" >/tmp/origami_editor_smoke.log 2>&1 &
SERVER_PID=$!

cleanup() {
  kill "${SERVER_PID}" 2>/dev/null || true
  wait "${SERVER_PID}" 2>/dev/null || true
}
trap cleanup EXIT

# Wait until server is ready
for _ in $(seq 1 30); do
  if curl -fsS "${BASE_URL}/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done

echo "[1/16] Checking static index.html..."
INDEX_HTML="$(curl -fsS "${BASE_URL}/")"
grep -q "Origami Designer" <<<"${INDEX_HTML}"

echo "[2/16] Checking GET /api/health..."
HEALTH_JSON="$(curl -fsS "${BASE_URL}/api/health")"
python3 -c '
import json, sys
d = json.loads(sys.argv[1])
assert d["ok"] is True, d
assert d["origami_query"] is True, d
assert d["z3"] is True, d
assert d["cpp_solver"] is True, d
assert d["solver_integrated"] is True, d
assert d["print3d"] is True, d
print("  health OK:", d)
' "${HEALTH_JSON}"

echo "[3/16] Checking POST /api/fold (valid thirds O5/O2 construction)..."
VALID_RESP="$(curl -fsS -X POST "${BASE_URL}/api/fold" \
  -H "Content-Type: application/json" \
  -d '{
    "declarations": [
      { "type": "line", "name": "Lright", "fold": "fold1", "args": ["RT", "RB"] },
      { "type": "line", "name": "Lmidvert", "fold": "fold2", "args": ["RT", "LT"] },
      { "type": "line", "name": "Lcross", "fold": "fold5_2", "args": ["LT", "RT", "Lmidvert"] },
      { "type": "line", "name": "Lleft", "fold": "fold1", "args": ["LT", "LB"] },
      { "type": "line", "name": "Ltop", "fold": "fold1", "args": ["LT", "RT"] },
      { "type": "point", "name": "pltemp", "kind": "intersect", "l1": "Lcross", "l2": "Lleft" },
      { "type": "line", "name": "Lperp", "fold": "fold2", "args": ["pltemp", "RT"] },
      { "type": "point", "name": "pthird1", "kind": "intersect", "l1": "Ltop", "l2": "Lperp" }
    ],
    "fold": { "name": "Lotherthird", "op": "fold2", "args": ["pthird1", "RT"] }
  }')"
python3 -c '
import json, sys
d = json.loads(sys.argv[1])
assert d["valid"] is True, d
assert "Lotherthird" in d["lines"], d
assert abs(d["points"]["pthird1"]["x"] - 1.0/3.0) < 1e-6, d["points"]["pthird1"]
assert abs(d["lines"]["Lotherthird"]["x1"] - 2.0/3.0) < 1e-6, d["lines"]["Lotherthird"]
print("  valid thirds OK (pthird1.x =", d["points"]["pthird1"]["x"], ")")
' "${VALID_RESP}"

echo "[4/16] Checking POST /api/fold (valid Axiom O6)..."
O6_RESP="$(curl -fsS -X POST "${BASE_URL}/api/fold" \
  -H "Content-Type: application/json" \
  -d '{
    "declarations": [
      { "type": "line", "name": "Lbot", "fold": "fold1", "args": ["LB", "RB"] },
      { "type": "line", "name": "Lright", "fold": "fold1", "args": ["RT", "RB"] }
    ],
    "fold": { "name": "L3", "op": "fold6_2", "args": ["RT", "Lbot", "LB", "Lright"] }
  }')"
python3 -c '
import json, sys
d = json.loads(sys.argv[1])
assert d["valid"] is True and "L3" in d["lines"], d
print("  valid O6 OK:", d["lines"]["L3"])
' "${O6_RESP}"

echo "[5/16] Checking POST /api/fold (invalid unreachable O5 -> UNSAT)..."
INVALID_RESP="$(curl -fsS -X POST "${BASE_URL}/api/fold" \
  -H "Content-Type: application/json" \
  -d '{
    "declarations": [
      { "type": "point", "name": "p1", "kind": "grid", "a": 1, "b": 5, "c": 1, "d": 5 },
      { "type": "line", "name": "Ltop", "fold": "fold1", "args": ["LT", "RT"] }
    ],
    "fold": { "name": "Lbad", "op": "fold5_1", "args": ["LB", "p1", "Ltop"] }
  }')"
python3 -c '
import json, sys
d = json.loads(sys.argv[1])
assert d["valid"] is False and d["reason"] == "UNSAT", d
print("  invalid O5 rejected OK:", d["message"])
' "${INVALID_RESP}"

echo "[6/16] Checking POST /api/split (valid split at symbolic intersection)..."
SPLIT_OK_RESP="$(curl -fsS -X POST "${BASE_URL}/api/split" \
  -H "Content-Type: application/json" \
  -d '{
    "declarations": [
      { "type": "line", "name": "L1", "fold": "fold1", "args": ["LB", "RT"] },
      { "type": "line", "name": "L2", "fold": "fold1", "args": ["LT", "RB"] },
      { "type": "point", "name": "p1", "kind": "intersect", "l1": "L1", "l2": "L2" }
    ],
    "split": {
      "target": "L1",
      "root_line": "L1",
      "point": "p1",
      "left": "L1_1",
      "right": "L1_2",
      "segment": { "x1": 0.0, "y1": 0.0, "x2": 1.0, "y2": 1.0 }
    }
  }')"
python3 -c '
import json, sys
d = json.loads(sys.argv[1])
assert d["valid"] is True, d
assert abs(d["segments"]["left"]["x2"] - 0.5) < 1e-6, d["segments"]
assert abs(d["segments"]["right"]["x1"] - 0.5) < 1e-6, d["segments"]
print("  valid split OK:", d["segments"])
' "${SPLIT_OK_RESP}"

echo "[7/16] Checking POST /api/split (non-collinear point rejected by Z3)..."
SPLIT_BAD_COL="$(curl -fsS -X POST "${BASE_URL}/api/split" \
  -H "Content-Type: application/json" \
  -d '{
    "declarations": [
      { "type": "line", "name": "L1", "fold": "fold1", "args": ["LB", "RT"] }
    ],
    "split": {
      "target": "L1",
      "root_line": "L1",
      "point": "LT",
      "left": "L1_1",
      "right": "L1_2",
      "segment": { "x1": 0.0, "y1": 0.0, "x2": 1.0, "y2": 1.0 }
    }
  }')"
python3 -c '
import json, sys
d = json.loads(sys.argv[1])
assert d["valid"] is False and d["reason"] == "NOT_COLINEAR", d
print("  non-collinear split rejected OK:", d["message"])
' "${SPLIT_BAD_COL}"

echo "[8/16] Checking POST /api/split (endpoint degenerate split rejected)..."
SPLIT_BAD_END="$(curl -fsS -X POST "${BASE_URL}/api/split" \
  -H "Content-Type: application/json" \
  -d '{
    "declarations": [
      { "type": "line", "name": "L1", "fold": "fold1", "args": ["LB", "RT"] }
    ],
    "split": {
      "target": "L1",
      "root_line": "L1",
      "point": "LB",
      "left": "L1_1",
      "right": "L1_2",
      "segment": { "x1": 0.0, "y1": 0.0, "x2": 1.0, "y2": 1.0 }
    }
  }')"
python3 -c '
import json, sys
d = json.loads(sys.argv[1])
assert d["valid"] is False and d["reason"] == "DEGENERATE_SPLIT", d
print("  endpoint split rejected OK:", d["message"])
' "${SPLIT_BAD_END}"

echo "[9/16] Checking POST /api/split (valid split on grid crease)..."
SPLIT_GRID_RESP="$(curl -fsS -X POST "${BASE_URL}/api/split" \
  -H "Content-Type: application/json" \
  -d '{
    "declarations": [
      { "type": "crease", "line": "grid_v_1_2" },
      { "type": "point", "name": "g_1_2_1_2", "kind": "grid", "a": 1, "b": 2, "c": 1, "d": 2 }
    ],
    "split": {
      "target": "grid_v_1_2",
      "root_line": "grid_v_1_2",
      "point": "g_1_2_1_2",
      "left": "grid_v_1_2_1",
      "right": "grid_v_1_2_2",
      "segment": { "x1": 0.5, "y1": 0.0, "x2": 0.5, "y2": 1.0 }
    }
  }')"
python3 -c '
import json, sys
d = json.loads(sys.argv[1])
assert d["valid"] is True, d
assert abs(d["segments"]["left"]["y2"] - 0.5) < 1e-6, d["segments"]
print("  grid crease split OK")
' "${SPLIT_GRID_RESP}"

echo "[10/16] Checking POST /api/solve (global FOLDABLE on Waterbomb Base)..."
SOLVE_WB="$(python3 -c '
import json, urllib.request, sys
in_text = "4 9\n0 0\n1 0\n1 1\n0 1\n0.5 0.5\n0.5 0\n0.5 1\n0 0.5\n1 0.5\n8\n0 4\n4 2\n3 4\n4 1\n5 4\n4 6\n7 4\n4 8\n"
req = urllib.request.Request(
    sys.argv[1] + "/api/solve",
    data=json.dumps({"in_text": in_text, "mode": "global", "extend": False}).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(req) as resp:
    assert resp.status == 200
    d = json.loads(resp.read().decode())
assert d["ok"] is True and d["status"] == "FOLDABLE" and d["foldable"] is True, d
assert d["num_faces"] == 8 and len(d["assignments"]) == 8 and len(d["faces"]) == 8, d
print("  /api/solve Waterbomb FOLDABLE OK:", d["num_faces"], "faces")
' "${BASE_URL}")"
echo "${SOLVE_WB}"

echo "[11/16] Checking POST /api/solve (UNSAT on kawasaki_fail.in)..."
SOLVE_UNSAT="$(python3 -c '
import json, urllib.request, sys, pathlib
in_text = pathlib.Path(sys.argv[2]).read_text()
req = urllib.request.Request(
    sys.argv[1] + "/api/solve",
    data=json.dumps({"in_text": in_text, "mode": "global"}).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(req) as resp:
    assert resp.status == 200
    d = json.loads(resp.read().decode())
assert d["ok"] is True and d["status"] == "UNSAT" and d["sat"] is False, d
assert all(a["type"] == "U" for a in d["assignments"]), d["assignments"]
print("  /api/solve kawasaki_fail UNSAT OK")
' "${BASE_URL}" "${SCRIPT_DIR}/../test_files/kawasaki_fail.in")"
echo "${SOLVE_UNSAT}"

echo "[12/16] Checking POST /api/solve (NOT_GLOBALLY_FOLDABLE + cycle on ring_cycle.in)..."
SOLVE_CYCLE="$(python3 -c '
import json, urllib.request, sys, pathlib
in_text = pathlib.Path(sys.argv[2]).read_text()
req = urllib.request.Request(
    sys.argv[1] + "/api/solve",
    data=json.dumps({"in_text": in_text, "mode": "global", "max_iters": 64}).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(req) as resp:
    assert resp.status == 200
    d = json.loads(resp.read().decode())
assert d["ok"] is True and d["status"] == "NOT_GLOBALLY_FOLDABLE" and d["foldable"] is False, d
assert len(d["cycle_creases"]) > 0, d
assert any(a["conflict"] for a in d["assignments"]), d["assignments"]
print("  /api/solve ring_cycle NOT_GLOBALLY_FOLDABLE OK, cycle_creases =", d["cycle_creases"])
' "${BASE_URL}" "${SCRIPT_DIR}/../test_files/ring_cycle.in")"
echo "${SOLVE_CYCLE}"

echo "[13/16] Checking POST /api/solve (--mode mv on cross.in)..."
SOLVE_MV="$(python3 -c '
import json, urllib.request, sys, pathlib
in_text = pathlib.Path(sys.argv[2]).read_text()
req = urllib.request.Request(
    sys.argv[1] + "/api/solve",
    data=json.dumps({"in_text": in_text, "mode": "mv"}).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(req) as resp:
    assert resp.status == 200
    d = json.loads(resp.read().decode())
assert d["ok"] is True and d["status"] == "MV_SAT" and d["foldable"] is None, d
assert len(d["assignments"]) == 4, d
print("  /api/solve cross.in MV_SAT OK")
' "${BASE_URL}" "${SCRIPT_DIR}/../test_files/cross.in")"
echo "${SOLVE_MV}"

echo "[14/16] Checking POST /api/print3d (folded binary STL with hinges)..."
PRINT3D_FOLDED="$(python3 -c '
import json, struct, urllib.request, sys
in_text = "4 9\n0 0\n1 0\n1 1\n0 1\n0.5 0.5\n0.5 0\n0.5 1\n0 0.5\n1 0.5\n8\n0 4\n4 2\n3 4\n4 1\n5 4\n4 6\n7 4\n4 8\n"
sreq = urllib.request.Request(
    sys.argv[1] + "/api/solve",
    data=json.dumps({"in_text": in_text, "mode": "global"}).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(sreq) as sresp:
    fold_json = json.loads(sresp.read().decode())
fold_json.pop("assignments", None)

preq = urllib.request.Request(
    sys.argv[1] + "/api/print3d",
    data=json.dumps({
        "fold_json": fold_json,
        "mode": "folded",
        "format": "binary",
        "size": 100.0,
        "layer_thickness": 0.4,
        "connect_hinges": True,
    }).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(preq) as presp:
    assert presp.status == 200
    raw = presp.read()
    tri_hdr = int(presp.headers["X-Origami-Triangles"])
    bbox = presp.headers["X-Origami-Bbox"]
assert len(raw) >= 84
(tri_count,) = struct.unpack("<I", raw[80:84])
assert tri_count == tri_hdr and tri_count > 0, (tri_count, tri_hdr)
assert len(raw) == 84 + 50 * tri_count, (len(raw), tri_count)
print(f"  /api/print3d folded binary STL OK: {tri_count} triangles, bbox={bbox}")
' "${BASE_URL}")"
echo "${PRINT3D_FOLDED}"

echo "[15/16] Checking POST /api/print3d (plate OBJ on ring_cycle unfoldable pattern)..."
PRINT3D_PLATE="$(python3 -c '
import json, urllib.request, sys, pathlib
in_text = pathlib.Path(sys.argv[2]).read_text()
sreq = urllib.request.Request(
    sys.argv[1] + "/api/solve",
    data=json.dumps({"in_text": in_text, "mode": "global", "max_iters": 64}).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(sreq) as sresp:
    fold_json = json.loads(sresp.read().decode())
fold_json.pop("assignments", None)
assert fold_json["foldable"] is False

preq = urllib.request.Request(
    sys.argv[1] + "/api/print3d",
    data=json.dumps({
        "fold_json": fold_json,
        "mode": "plate",
        "format": "obj",
        "size": 80.0,
        "base_thickness": 2.0,
    }).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(preq) as presp:
    assert presp.status == 200
    obj_text = presp.read().decode("utf-8")
assert "\nv " in obj_text and "\nf " in obj_text
print("  /api/print3d plate OBJ OK:", len(obj_text), "bytes")
' "${BASE_URL}" "${SCRIPT_DIR}/../test_files/ring_cycle.in")"
echo "${PRINT3D_PLATE}"

echo "[16/16] Checking POST /api/print3d rejects folded mode when foldable=false..."
PRINT3D_REJECT="$(python3 -c '
import json, urllib.request, urllib.error, sys, pathlib
in_text = pathlib.Path(sys.argv[2]).read_text()
sreq = urllib.request.Request(
    sys.argv[1] + "/api/solve",
    data=json.dumps({"in_text": in_text, "mode": "global", "max_iters": 64}).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(sreq) as sresp:
    fold_json = json.loads(sresp.read().decode())

preq = urllib.request.Request(
    sys.argv[1] + "/api/print3d",
    data=json.dumps({"fold_json": fold_json, "mode": "folded", "format": "binary"}).encode(),
    headers={"Content-Type": "application/json"},
)
try:
    urllib.request.urlopen(preq)
    raise AssertionError("Expected HTTP 400 for foldable=false")
except urllib.error.HTTPError as err:
    assert err.code == 400, err.code
    d = json.loads(err.read().decode())
    assert d["ok"] is False and d["status"] == "BAD_REQUEST", d
    print("  /api/print3d unfoldable rejection OK:", d["message"])
' "${BASE_URL}" "${SCRIPT_DIR}/../test_files/ring_cycle.in")"
echo "${PRINT3D_REJECT}"

echo "[17/17] Checking POST /api/print3d (fold3d real 3D rotation binary STL)..."
PRINT3D_FOLD3D="$(python3 -c '
import json, struct, urllib.request, sys
in_text = "4 6\n0 0\n100 0\n100 100\n0 100\n50 0\n50 100\n1\n4 5\n"
sreq = urllib.request.Request(
    sys.argv[1] + "/api/solve",
    data=json.dumps({"in_text": in_text, "mode": "global"}).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(sreq) as sresp:
    fold_json = json.loads(sresp.read().decode())
fold_json.pop("assignments", None)

preq = urllib.request.Request(
    sys.argv[1] + "/api/print3d",
    data=json.dumps({
        "fold_json": fold_json,
        "mode": "fold3d",
        "format": "binary",
        "size": 100.0,
        "curl": 90.0,
    }).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(preq) as presp:
    assert presp.status == 200
    raw = presp.read()
    tri_hdr = int(presp.headers["X-Origami-Triangles"])
    bbox = presp.headers["X-Origami-Bbox"]
    mode_hdr = presp.headers["X-Origami-Mode"]
    tears_hdr = int(presp.headers.get("X-Origami-Tearing-Warnings", "0"))
assert mode_hdr == "fold3d", mode_hdr
assert tears_hdr == 0, tears_hdr
assert len(raw) >= 84
(tri_count,) = struct.unpack("<I", raw[80:84])
assert tri_count == tri_hdr and tri_count == 4, (tri_count, tri_hdr)
assert len(raw) == 84 + 50 * tri_count, (len(raw), tri_count)
print(f"  /api/print3d fold3d binary STL OK: {tri_count} triangles, bbox={bbox}, tearing={tears_hdr}")
' "${BASE_URL}")"
echo "${PRINT3D_FOLD3D}"

echo "[18/18] Checking POST /api/solve with multiple engines (mono/real_sym & cegar/no-learn)..."
SOLVE_ENGINES="$(python3 -c '
import json, urllib.request, sys, pathlib
wb = "4 9\n0 0\n1 0\n1 1\n0 1\n0.5 0.5\n0.5 0\n0.5 1\n0 0.5\n1 0.5\n8\n0 4\n4 2\n3 4\n4 1\n5 4\n4 6\n7 4\n4 8\n"
req1 = urllib.request.Request(
    sys.argv[1] + "/api/solve",
    data=json.dumps({"in_text": wb, "mode": "global", "engine": "mono", "encoding": "real_sym"}).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(req1) as r1:
    d1 = json.loads(r1.read().decode())
assert d1["ok"] is True and d1["status"] == "FOLDABLE" and d1["engine"] == "mono" and d1["encoding"] == "real_sym", d1

ring = pathlib.Path(sys.argv[2]).read_text()
req2 = urllib.request.Request(
    sys.argv[1] + "/api/solve",
    data=json.dumps({"in_text": ring, "mode": "global", "engine": "cegar", "learn": False, "max_iters": 64}).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(req2) as r2:
    d2 = json.loads(r2.read().decode())
assert d2["ok"] is True and d2["status"] == "NOT_GLOBALLY_FOLDABLE" and d2["learn"] is False and d2["iterations"] == 16, d2
print("  /api/solve mono/real_sym (FOLDABLE) & cegar/no-learn (16 iters) OK")
' "${BASE_URL}" "${SCRIPT_DIR}/../test_files/ring_cycle.in")"
echo "${SOLVE_ENGINES}"

echo "ALL SMOKE TESTS PASSED!"
