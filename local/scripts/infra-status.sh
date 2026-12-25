#!/usr/bin/env bash
# infra-status.sh — no_agent infra monitor (converted 2026-12-16; was cron monitor_script).
# Runs every tick via cron with NO LLM. stdout IS the delivery:
#   - empty stdout  -> nothing is sent (normal state)
#   - Japanese alert line(s) -> ONLY on real state transitions or persistent outages
# Deterministic guard unchanged from the 2026-12-14 design: the AGENT cannot fix a dead
# manager (its own LLM runs through that manager), so this script itself detects
# phase=paused or state=recovery_required and spawns ~/comfy-recover.sh --notify
# (LLM-free plain HTTP; never during generation running/accepted/preparing; never when
# the manager host is unreachable; 30-min cooldown; flock; log=autorecover.log).
#
# Alert rules (hysteresis so volatile counters do NOT re-alert every tick — an episode
# produces at most enter+clear lines):
#   gpu:    enter HIGH when 503_1h>100 or exhaust_24h>5 (the agreed 2026-12-15 trigger);
#           clear when 503_1h<30 AND exhaust_24h<=5
#   manager: bad = down / paused / recovery_required. Alert on enter; +1 escalation line
#           at ~20 min and ~60 min persistence; recovery line on return to ok.
#   offload: stuck = offload.state=running past its expiresAt (a held lease does
#           NOT self-restore — the LLM stays offloaded indefinitely). Enter alert
#           with elapsed minutes, escalation at 60 min past expiry, clear line on
#           end (cancel/finish/restart). In-window offload (before expiry) is OK.
#           Fix is human-side: POST /offload/cancel or manager restart.
#   piweb:  bad = no HTTP or code not in 200/302/307. Enter/recovery lines
#           (fix is human-side: loginctl enable-linger ai).
#   disk:   bad = free <15%. Enter/recovery.
# Full status + raw counters are kept OUT of stdout (in last_status.txt /
# gpu_counters.txt) so alerts stay signal-only. First run initializes silently.
# Test overrides: COMFY_MANAGER_URL INFRA_LOGS_DIR INFRA_SESSIONS_DIR INFRA_PIWEB_URL INFRA_STATE_DIR INFRA_STATUS_BODY

STATE_DIR="${INFRA_STATE_DIR:-/home/ai/.hermes-patched/state/infra-monitor}"
LOGDIR="${INFRA_LOGS_DIR:-/home/ai/.hermes-patched/logs}"
SESSDIR="${INFRA_SESSIONS_DIR:-/home/ai/.hermes-patched/sessions}"
PIWEB_URL="${INFRA_PIWEB_URL:-}"  # pi-web停用方針 2026-12-18: 空=監視オフ(INFRA_PIWEB_URL指定で復活)
LOCK="$STATE_DIR/comfy-recover.lock"
COOLDOWN="$STATE_DIR/last_attempt"
ALOG="$STATE_DIR/autorecover.log"
ASTATE="$STATE_DIR/alert_state"
now=$(date +%s)

raw=$(grep -o 'COMFY_MANAGER_TOKEN=[^ ]*' /home/ai/kick-pi-web.sh | head -1)
raw=${raw#COMFY_MANAGER_TOKEN=}
raw=${raw#\"}; raw=${raw%\"}
TOKEN=$raw
BASE="${COMFY_MANAGER_URL:-http://192.168.0.158:8090}"

# NOTE: run at top level (NOT via command substitution) so PHASE/STATEV stay in this shell.
PHASE=""
STATEV=""
manager_line="down"
body=$(curl -s -m 10 -H "Authorization: Bearer $TOKEN" "$BASE/status" 2>/dev/null)
[ -n "${INFRA_STATUS_BODY:-}" ] && [ -f "$INFRA_STATUS_BODY" ] && body=$(cat "$INFRA_STATUS_BODY")
if [ -n "$body" ]; then
  phase=$(printf '%s' "$body" | grep -oE '"managerPhase"[[:space:]]*:[[:space:]]*"[^"]*"' | head -1 | cut -d'"' -f4)
  state=$(printf '%s' "$body" | grep -oE '"state"[[:space:]]*:[[:space:]]*"[^"]*"' | head -1 | cut -d'"' -f4)
  if [ -n "$phase" ]; then
    PHASE=$phase
    STATEV=${state:-none}
    manager_line="${PHASE}.${STATEV}"
  fi
fi

# offload window stall (2026-12-22): a lease held past expiresAt is never
# self-restored (verified with 503s continuing past expiry until manual cancel).
OFF_STATE=""
OFF_EXP=0
offobj=$(printf '%s' "$body" | grep -oE '"offload"[[:space:]]*:[[:space:]]*\{[^}]*\}' | head -1)
if [ -n "$offobj" ]; then
  OFF_STATE=$(printf '%s' "$offobj" | grep -oE '"state"[[:space:]]*:[[:space:]]*"[^"]*"' | head -1 | cut -d'"' -f4)
  offexp_ms=$(printf '%s' "$offobj" | grep -oE '"expiresAt"[[:space:]]*:[[:space:]]*[0-9]+' | head -1 | grep -oE '[0-9]+' | tail -1)
  [ -n "$offexp_ms" ] && OFF_EXP=$((offexp_ms / 1000))
fi

maybe_autorecover() {
  [ -z "$PHASE" ] && return                              # manager host unreachable: human path
  [ "$PHASE" = "paused" ] || echo "$STATEV" | grep -q 'recovery_required' || return
  case "$STATEV" in running|accepted|preparing) return;; esac   # generation active — don't touch
  last=0
  [ -f "$COOLDOWN" ] && last=$(cat "$COOLDOWN" 2>/dev/null || echo 0)
  [ "$last" -gt 0 ] && [ $((now - last)) -lt 1800 ] && return
  echo "$now" > "$COOLDOWN"
  echo "$(date -Is) monitor-autorecover trigger: phase=$PHASE state=$STATEV" >> "$ALOG"
  nohup flock -n "$LOCK" /home/ai/comfy-recover.sh --notify >> "$ALOG" 2>&1 &
}

st_piweb() {
  [ -z "$PIWEB_URL" ] && { echo skip; return; }
  code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' "$PIWEB_URL" 2>/dev/null) || { echo down; return; }
  [ "$code" = "000" ] && { echo down; return; }
  echo "$code"
}

# counters ALWAYS computed (for gpu_counters.txt); alerting uses hysteresis below.
n503=0; nlex=0
if [ -f "$LOGDIR/errors.log" ]; then
  cutoff=$(date -d '1 hour ago' '+%Y-%m-%d %H:%M:%S')
  # Only count timestamped log lines; Traceback continuation lines (e.g.
  # openai.InternalServerError: ...'LLM inference is paused...') start with
  # letters and pass a naive string >= cutoff comparison, inflating counts.
  n503=$(awk -v c="$cutoff" '/^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}/ && $1" "substr($2,1,8) >= c && /LLM inference is paused/ {n++} END{print n+0}' "$LOGDIR/errors.log")
fi
nlex=$(find "$SESSDIR" -maxdepth 1 -name 'request_dump_*.json' -mtime -1 2>/dev/null | head -100 | xargs -r grep -l "max_retries_exhausted" 2>/dev/null | wc -l)
disk=$(df -h /home | awk 'NR==2 {gsub("%","",$5); print 100-$5}')
piweb=$(st_piweb)

if [ "$manager_line" != "down" ]; then
  maybe_autorecover
fi

# current classification
mgr_cur=ok
if [ "$manager_line" = "down" ]; then mgr_cur=bad; fi
if [ "$PHASE" = "paused" ]; then mgr_cur=bad; fi
echo "$STATEV" | grep -q 'recovery_required' && mgr_cur=bad
gpu_cur=ok
{ [ "$n503" -gt 100 ] || [ "$nlex" -gt 5 ]; } && gpu_cur=HIGH
pi_cur=ok
case "$piweb" in 200|302|307|skip) ;; *) pi_cur=bad;; esac
disk_cur=ok
[ "$disk" -lt 15 ] && disk_cur=bad
off_cur=ok; off_past=0
if [ "$OFF_STATE" = "running" ] && [ "$OFF_EXP" -gt 0 ] && [ "$now" -gt "$OFF_EXP" ]; then
  off_cur=stuck; off_past=$((now - OFF_EXP))
fi

# previous alert state
prev_gpu=""; prev_mgr=""; prev_mgr_since=""; prev_mgr_lvl=""; prev_pi=""; prev_disk=""
prev_off=""; prev_off_exp=""
if [ -f "$ASTATE" ]; then
  prev_gpu=$(grep -oE '^gpu=[A-Za-z]+' "$ASTATE" | head -1 | cut -d= -f2)
  prev_mgr=$(grep -oE '^mgr=[a-z]+' "$ASTATE" | head -1 | cut -d= -f2)
  prev_mgr_since=$(grep -oE '^mgr_since=[0-9]+' "$ASTATE" | head -1 | cut -d= -f2)
  prev_mgr_lvl=$(grep -oE '^mgr_lvl=[0-9]+' "$ASTATE" | head -1 | cut -d= -f2)
  prev_pi=$(grep -oE '^piweb=[a-z]+' "$ASTATE" | head -1 | cut -d= -f2)
  prev_disk=$(grep -oE '^disk=[a-z]+' "$ASTATE" | head -1 | cut -d= -f2)
  prev_off=$(grep -oE '^offload=[a-z]+' "$ASTATE" | head -1 | cut -d= -f2)
  prev_off_exp=$(grep -oE '^off_exp=[0-9]+' "$ASTATE" | head -1 | cut -d= -f2)
fi
init_run=0
if [ -z "$prev_gpu" ] || [ -z "$prev_mgr" ] || [ -z "$prev_pi" ] || [ -z "$prev_disk" ] || [ -z "$prev_off" ]; then
  init_run=1
  # on re-init during a bad state, anchor the outage timer to now (no back-dated escalation)
  if [ "$mgr_cur" = "bad" ]; then mgr_since_new=$now; mgr_lvl_new=0; fi
fi

alerts=""
add() { alerts="${alerts}$1\n"; }

# GPU hysteresis
gpu_new="$gpu_cur"
if [ "$init_run" -eq 0 ]; then
  if [ "$prev_gpu" = "ok" ] && [ "$gpu_cur" = "HIGH" ]; then
    add "GPU競合 HIGH 進入(503_1h=${n503}, exhaust_24h=${nlex})"
  elif [ "$prev_gpu" = "HIGH" ] && [ "$n503" -lt 30 ] && [ "$nlex" -le 5 ]; then
    add "GPU競合 解消(503_1h=${n503}, exhaust_24h=${nlex})"
    gpu_new=ok
  elif [ "$prev_gpu" = "HIGH" ]; then
    gpu_new=HIGH   # episode continues: no re-alert
  fi
fi

# manager transitions + escalation
mgr_new="$mgr_cur"
if [ "$init_run" -eq 0 ]; then
  if [ "$prev_mgr" = "ok" ] && [ "$mgr_cur" = "bad" ]; then
    if [ "$manager_line" = "down" ]; then
      add "manager 到達不能(${BASE}) — 自動復旧は起動しません(要人手確認)"
    else
      add "manager 異常: ${manager_line}; 自動復旧を起動しました(autorecover.log 参照)"
    fi
    mgr_new=bad
    mgr_since_new=$now; mgr_lvl_new=0
  elif [ "$prev_mgr" = "bad" ] && [ "$mgr_cur" = "bad" ]; then
    ms=${prev_mgr_since:-0}; [ "$ms" -le 0 ] 2>/dev/null && ms=$now
    dur=$(( now - ms ))
    lvl=${prev_mgr_lvl:-0}
    if [ "$dur" -ge 3600 ] && [ "$lvl" -lt 2 ]; then
      add "manager 異常が約1時間継続、自動復旧で復旧していません — ComfyUI/manager ホストの確認を推奨(Hermes LLM 停止中)"
      mgr_lvl_new=2
    elif [ "$dur" -ge 1200 ] && [ "$lvl" -lt 1 ]; then
      add "manager 異常が約20分継続(自動復旧は試行済み/クールダウン中)"
      mgr_lvl_new=1
    else
      mgr_lvl_new=$lvl
    fi
    mgr_since_new=$ms
    mgr_new=bad
  elif [ "$prev_mgr" = "bad" ] && [ "$mgr_cur" = "ok" ]; then
    add "manager 復旧: ${manager_line}"
    mgr_new=ok
  fi
fi

# piweb transitions
pi_new="$pi_cur"
if [ "$init_run" -eq 0 ]; then
  if [ "$prev_pi" = "ok" ] && [ "$pi_cur" = "bad" ]; then
    add "pi-web 応答なし(${piweb}) — 復旧手順: loginctl enable-linger ai(ユーザー側の手動操作)"
    pi_new=bad
  elif [ "$prev_pi" = "bad" ] && [ "$pi_cur" = "ok" ]; then
    [ "$piweb" = skip ] || add "pi-web 復旧(${piweb})"
    pi_new=ok
  fi
fi

# disk transitions
disk_new="$disk_cur"
if [ "$init_run" -eq 0 ]; then
  if [ "$prev_disk" = "ok" ] && [ "$disk_cur" = "bad" ]; then
    add "ディスク空きが低いです: ${disk}% しかありません"
    disk_new=bad
  elif [ "$prev_disk" = "bad" ] && [ "$disk_cur" = "ok" ]; then
    add "ディスク空き 回復: ${disk}%"
    disk_new=ok
  fi
fi

# offload window stall (running past expiry => held, never self-restoring)
off_new="$off_cur"
off_exp_new=0
if [ "$init_run" -eq 0 ]; then
  if [ "$prev_off" = "ok" ] && [ "$off_cur" = "stuck" ]; then
    add "offloadウィンドウが leases 期限を$((off_past/60))分超過しても running のまま(保持状態、自動復旧しません) — 手動回復: ~/.hermes-patched/scripts/comfy-offload.sh cancel (または /offload cancel)、継続予定なら resume"
    off_new=stuck; off_exp_new=$OFF_EXP
  elif [ "$prev_off" = "stuck" ] && [ "$off_cur" = "stuck" ]; then
    oexp=${prev_off_exp:-$OFF_EXP}
    opast=$((now - oexp))
    if [ "$opast" -ge 3600 ]; then
      add "offloadウィンドウが期限超過から1時間以上 running 継続(LLM停止中) — 解除方法: ~/.hermes-patched/scripts/comfy-offload.sh cancel (または /offload cancel、manager 再起動)"
    fi
    off_new=stuck; off_exp_new=$oexp
  elif [ "$prev_off" = "stuck" ] && [ "$off_cur" = "ok" ]; then
    [ "$manager_line" = "down" ] || add "offloadウィンドウ 終了(state=${OFF_STATE:-none})"
    off_new=ok
  fi
else
  # first run anchored silently, keeps escalation timing correct
  [ "$off_cur" = "stuck" ] && off_exp_new=$OFF_EXP
fi

# persist state + debug files
mkdir -p "$STATE_DIR"
{
  echo "gpu=$gpu_new"
  echo "mgr=$mgr_new"
  echo "mgr_since=${mgr_since_new:-${prev_mgr_since:-$now}}"
  echo "mgr_lvl=${mgr_lvl_new:-${prev_mgr_lvl:-0}}"
  echo "piweb=$pi_new"
  echo "disk=$disk_new"
  echo "offload=$off_new"
  echo "off_exp=${off_exp_new:-0}"
  echo "updated=$now"
} > "$ASTATE"
echo "$(date -Is) manager=$manager_line piweb=$piweb disk_free_pct=$disk 503_1h=$n503 exhaust_24h=$nlex gpu=$gpu_new offload=${OFF_STATE:-none} off_exp=${OFF_EXP:-0}" > "$STATE_DIR/last_status.txt"

if [ -n "$alerts" ]; then
  printf '%b' "$alerts"
fi
exit 0
