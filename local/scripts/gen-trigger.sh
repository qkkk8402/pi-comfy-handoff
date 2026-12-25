#!/usr/bin/env bash
# gen-trigger.sh — coarse, deterministic gate for the idle-time batch image generator.
# idle: manager quiet (no active ops) for >=45min, judged from /status, AND no recent
#       inbound chat activity (gen-chat-active.py; user-present => never start a batch).
# pending: executable open rows EXCLUDING the in-flight batch theme (gen-bank-count.py).
#          [blocked ...] rows are excluded -> they no longer fake a non-empty queue.
# blocked: count of [blocked ...] rows (informational; never pick these).
# batch: none | resume <done>/<target> | done(completed one batch today)
# Output changes only when the coarse state flips -> agent runs only on transitions.
S=~/.hermes-patched/state/gen-monitor
mkdir -p "$S"

raw=$(grep -o 'COMFY_MANAGER_TOKEN=[^ ]*' /home/ai/kick-pi-web.sh | head -1)
raw=${raw#COMFY_MANAGER_TOKEN=}; raw=${raw#\"}; raw=${raw%\"}
TOKEN=$raw; BASE="${COMFY_MANAGER_URL:-http://192.168.0.158:8090}"

body=$(curl -s -m 10 -H "Authorization: Bearer $TOKEN" "$BASE/status" 2>/dev/null)
phase=$(printf '%s' "$body" | grep -o '"managerPhase":"[^"]*"' | head -1 | cut -d'"' -f4)

busy=1
if [ "$phase" = "llm_ready" ]; then
  if ! printf '%s' "$body" | grep -q '"inFlight":true'; then busy=0; fi
fi

now=$(date +%s)
if [ "$busy" = 1 ]; then echo "$now" > "$S/last_busy"; fi
last_busy=$(cat "$S/last_busy" 2>/dev/null || echo 0)
idle=0
ca=$(python3 /home/ai/.hermes-patched/scripts/gen-chat-active.py 2>/dev/null || echo 1)
if [ "$ca" = 0 ] && [ $((now - last_busy)) -ge 2700 ]; then idle=1; fi

CNT=$(python3 /home/ai/.hermes-patched/scripts/gen-bank-count.py 2>/dev/null)
pending=$(printf '%s' "$CNT" | grep -oE 'queue=[0-9]+' | cut -d= -f2)
blocked=$(printf '%s' "$CNT" | grep -oE 'blocked=[0-9]+' | cut -d= -f2)
pending=${pending:-0}; blocked=${blocked:-0}

ST="$S/gen_batch_state.json"
if [ -f "$ST" ]; then
  dn=$(grep -oE '"done"[[:space:]]*:[[:space:]]*[0-9]+' "$ST" | head -1 | grep -oE '[0-9]+')
  tg=$(grep -oE '"target"[[:space:]]*:[[:space:]]*[0-9]+' "$ST" | head -1 | grep -oE '[0-9]+')
  if [ -n "$dn" ] && [ -n "$tg" ] && [ "$dn" -ge "$tg" ]; then
    batch="done"
  else
    batch="resume ${dn:-0}/${tg:-0}"
  fi
else
  batch="none"
  # JST date: bank/gen_done dates are JST; host is UTC -> bare date +%F matched
  # yesterday's batch during 00:00-08:59 JST (false batch=done, seen 2026-12-19 08:01 JST)
  grep -q "\"$(TZ=Asia/Tokyo date +%F)\"" "$S/gen_done.json" 2>/dev/null && batch="done"
fi

echo "idle=$idle pending=$pending blocked=$blocked batch=$batch"
