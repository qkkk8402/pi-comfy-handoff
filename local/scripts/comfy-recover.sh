#!/usr/bin/env bash
# comfy-recover.sh — VRAM manager 点検・復旧（LLM を一切使わない）
# usage: comfy-recover.sh [--force-recover] [--notify]
# exit: 0 = llm_ready（正常 or 復旧成功） / 2 = 復旧できなかった / 3 = 生成稼働中（触らない）
set -u
BASE="${COMFY_MANAGER_URL:-http://192.168.122.1:8090}"
raw=$(grep -o 'COMFY_MANAGER_TOKEN=[^ ]*' /home/ai/kick-pi-web.sh | head -1)
raw=${raw#COMFY_MANAGER_TOKEN=}
raw=${raw#\"}; raw=${raw%\"}; raw=${raw#\'}; raw=${raw%\'}
TOKEN=$raw
FORCE=0; NOTIFY=0
[ "${1:-}" = "--force-recover" ] && FORCE=1
[ "${1:-}" = "--notify" ] && NOTIFY=1

api() { curl -s -m 20 -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' "$@"; }

# "PH STATE" を 1 行で返す
status_of() { python3 -c 'import sys,json
try:
    d=json.load(sys.stdin)
except Exception:
    print("parse_error parse_error"); raise SystemExit
print(d.get("managerPhase") or "none", d.get("state") or "none")'; }

read -r PH STATE < <(api "$BASE/status" | status_of)
echo "before: phase=$PH state=$STATE"

# 生成稼働中は何もしない（manager は稼働中 /recover・/connect を 409 で断るが、誤監視を防ぐ）
if [ "$STATE" = "running" ] || [ "$STATE" = "accepted" ] || [ "$STATE" = "preparing" ]; then
  echo "result: generation-in-progress (state=$STATE) — 触らない"
  exit 3
fi

need_recover=0
[ "$FORCE" = 1 ] && need_recover=1
if echo "$STATE" | grep -q 'recovery_required'; then need_recover=1; fi

poll_until_ready() {
  for i in $(seq 1 40); do
    sleep 5
    read -r PH STATE < <(api "$BASE/status" | status_of)
    echo "poll $i: phase=$PH state=$STATE"
    [ "$PH" = "llm_ready" ] && return 0
    [ "$STATE" = "running" ] && return 3
  done
  return 1
}

if [ "$need_recover" = 1 ]; then
  echo "requesting /recover ..."
  api -X POST "$BASE/recover" -d '{}' >/dev/null
  poll_until_ready || true
fi

if [ "$PH" != "llm_ready" ] && [ "$STATE" != "running" ]; then
  echo "requesting /connect ..."
  api -X POST "$BASE/connect" -d '{}' >/dev/null
  poll_until_ready || true
fi

if [ "$PH" = "llm_ready" ]; then
  echo "result: llm_ready"
  if [ "$NOTIFY" = 1 ] && [ "$need_recover" = 1 ]; then
    hermes send "comfy-recover: VRAM manager を llm_ready に復旧しました" >/dev/null 2>&1 || true
  fi
  exit 0
elif [ "$STATE" = "running" ]; then
  echo "result: generation-in-progress — 復旧不要"
  exit 3
else
  echo "result: STUCK (phase=$PH state=$STATE) — Pi側 /comfy メニューでの手動復旧が必要です"
  if [ "$NOTIFY" = 1 ]; then
    hermes send "comfy-recover: 復旧できませんでした (phase=$PH)。Pi の /comfy メニューで手動復旧が必要です" >/dev/null 2>&1 || true
  fi
  exit 2
fi
