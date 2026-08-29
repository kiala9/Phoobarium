#!/usr/bin/env bash
# End-to-end Linux harness: scan library, play, heartbeat extend, inspect ledger.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA_ROOT="${PHOOBARIUM_DATA_ROOT:-$HOME/.local/share/Foobaka}"
LIBRARY="${PHOOBARIUM_TEST_LIBRARY:-$DATA_ROOT/test-library}"
RPC=(python3 "$ROOT/scripts/harness-rpc.py")
export PHOOBARIUM_DATA_ROOT="$DATA_ROOT"
EVIDENCE="${PHOOBARIUM_EVIDENCE_DIR:-/opt/cursor/artifacts}"
mkdir -p "$EVIDENCE" "$DATA_ROOT/logs"

echo "== wait for harness =="
python3 - "$DATA_ROOT/run/harness.sock" <<'PY'
import socket, sys, time
from pathlib import Path
path = Path(sys.argv[1])
deadline = time.time() + 180
while time.time() < deadline:
    if path.exists():
        try:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.settimeout(2)
            sock.connect(str(path))
            sock.close()
            print(f"harness ready: {path}")
            raise SystemExit(0)
        except OSError:
            pass
    time.sleep(0.5)
raise SystemExit(f"timed out waiting for {path}")
PY

echo "== wait for connected mock bridge =="
python3 - "$ROOT/scripts/harness-rpc.py" <<'PY'
import json, subprocess, sys, time
rpc = sys.argv[1]
deadline = time.time() + 120
while time.time() < deadline:
    try:
        status = json.loads(subprocess.check_output(["python3", rpc, "bridge.status", "{}", "--timeout", "10"]))
    except Exception:
        time.sleep(0.5)
        continue
    print(status)
    if status.get("state") == "connected":
        raise SystemExit(0)
    time.sleep(0.5)
raise SystemExit("bridge did not connect")
PY

echo "== library.addRoot =="
"${RPC[@]}" library.addRoot "{\"path\":\"$LIBRARY\"}" --timeout 30 | tee "$EVIDENCE/library_add_root.json"

echo "== library.rescan =="
"${RPC[@]}" library.rescan "{}" --timeout 120 | tee "$EVIDENCE/library_rescan.json"

echo "== library.tracks =="
TRACKS=$("${RPC[@]}" library.tracks '{"offset":0,"limit":5}' --timeout 30)
echo "$TRACKS" | tee "$EVIDENCE/library_tracks_head.json"
START_ID=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["items"][0]["id"])' <<<"$TRACKS")
START_ALBUM=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["items"][0]["album"])' <<<"$TRACKS")
echo "start track $START_ID album=$START_ALBUM"

echo "== mark a few favorites =="
python3 - "$ROOT/scripts/harness-rpc.py" <<'PY'
import json, subprocess, sys
rpc = sys.argv[1]
page = json.loads(subprocess.check_output(["python3", rpc, "library.tracks", json.dumps({"offset":0,"limit":80}), "--timeout","30"]))
favs = [item["id"] for item in page["items"] if "Favorites" in (item.get("album") or "")][:6]
for track_id in favs:
    subprocess.check_call(["python3", rpc, "library.setFavorite", json.dumps({"trackId": track_id, "favorite": True}), "--timeout","30"])
print(f"marked {len(favs)} favorites")
PY

echo "== enable heartbeat =="
"${RPC[@]}" queue.setAutoplay '{"autoplaySimilar":true}' --timeout 30 | tee "$EVIDENCE/queue_set_autoplay.json"

echo "== player.playContext =="
"${RPC[@]}" player.playContext "{\"startTrackId\":\"$START_ID\"}" --timeout 60 | tee "$EVIDENCE/player_play_context.json"

echo "== queue after playContext =="
"${RPC[@]}" queue.page '{"offset":0,"limit":80}' --timeout 30 | tee "$EVIDENCE/queue_after_play.json"

echo "== force refresh (replaced_batch_id) =="
"${RPC[@]}" queue.maybeExtend "{\"currentTrackId\":\"$START_ID\",\"force\":true}" --timeout 60 | tee "$EVIDENCE/queue_force_extend.json"
CURRENT_ID=$("${RPC[@]}" player.getState --timeout 30 | python3 -c 'import json,sys; print((json.load(sys.stdin).get("track") or {}).get("id") or "")')
echo "second force seed $CURRENT_ID"
"${RPC[@]}" queue.maybeExtend "{\"currentTrackId\":\"${CURRENT_ID:-$START_ID}\",\"force\":true}" --timeout 60 | tee "$EVIDENCE/queue_force_extend_2.json"
"${RPC[@]}" queue.page '{"offset":0,"limit":80}' --timeout 30 | tee "$EVIDENCE/queue_after_force.json"

python3 - "$EVIDENCE/queue_after_force.json" <<'PY'
import json, sys
from collections import Counter
page = json.load(open(sys.argv[1]))
items = page.get("items") or []
print(f"queue total={page.get('total')} changed={page.get('changedCount')}")
albums = Counter((item.get("track") or {}).get("album") or "" for item in items[1:])
over = {album: count for album, count in albums.items() if count > 2}
print("future-tail album counts:", dict(albums))
if over:
    raise SystemExit(f"album quota violated: {over}")
print("album quota ok (no album > 2 in recommended tail)")
PY

echo "== wait for wall-clock milestones (35s sidecar) =="
sleep 38
"${RPC[@]}" player.getState --timeout 30 | tee "$EVIDENCE/player_state_after_listen.json"

LEDGER="$DATA_ROOT/data/event-ledger.sqlite3"
echo "== ledger query =="
sqlite3 -header -column "$LEDGER" "SELECT event_type, COUNT(*) AS n FROM events GROUP BY event_type ORDER BY event_type;" \
  | tee "$EVIDENCE/ledger_event_counts.txt"
sqlite3 -header -column "$LEDGER" "SELECT id, event_type, track_id, end_reason, substr(payload,1,180) AS payload FROM events ORDER BY recorded_at LIMIT 40;" \
  | tee "$EVIDENCE/ledger_events_head.txt"
sqlite3 -header -column "$LEDGER" "SELECT id, json_extract(payload,'$.milestone') AS milestone, json_extract(payload,'$.listened_ms') AS listened_ms FROM events WHERE event_type='play_progress_milestone' ORDER BY recorded_at;" \
  | tee "$EVIDENCE/ledger_milestones.txt"
sqlite3 -header -column "$LEDGER" "SELECT json_extract(payload,'$.batch_id') AS batch_id, json_extract(payload,'$.seed_track_id') AS seed, json_extract(payload,'$.force') AS force, json_extract(payload,'$.replaced_batch_id') AS replaced_batch_id, json_extract(payload,'$.item_count') AS item_count FROM events WHERE event_type='recommendation_batch' ORDER BY recorded_at;" \
  | tee "$EVIDENCE/ledger_recommendation_batches.txt"
sqlite3 -header -column "$LEDGER" "SELECT batch_id, COUNT(*) AS items FROM recommendation_items GROUP BY batch_id;" \
  | tee "$EVIDENCE/ledger_recommendation_items.txt"

echo "evidence written under $EVIDENCE"
