#!/usr/bin/env bash
# gen-themes-trigger.sh — coarse change-detector for the gen-theme-mine job.
# Emits exactly two tokens; the agent wakes only when the output CHANGES, so the probe token
# depends on state:
#   depleted=<0|1>       1 when the bank has no executable open row (avail=0 via gen-bank-count.py;
#                        [blocked ...] rows do not count as available work)
#   probe=<YYYY-MM-DD>   when depleted -> retry the miner at most once per DAY while the bank stays
#                        empty. Needed because monitor state is persisted BEFORE the agent runs
#                        (cron/monitor.py check_monitor), so a mining run that added nothing - or
#                        that failed outright - would otherwise never be retried until the week flipped.
#   probe=<G-W%V>        otherwise: ISO week, flips once a week -> the periodic (weekly) mining run.
# Deterministic within a day / within a week (no time-of-day, no counters), so consuming a theme
# does NOT wake the miner.
CNT=$(python3 /home/ai/.hermes-patched/scripts/gen-bank-count.py 2>/dev/null)
avail=$(printf '%s' "$CNT" | grep -oE 'avail=[0-9]+' | cut -d= -f2)
avail=${avail:-0}
if [ "$avail" = "0" ]; then
  echo "depleted=1 probe=$(date +%F)"
else
  echo "depleted=0 probe=$(date +%G-W%V)"
fi
