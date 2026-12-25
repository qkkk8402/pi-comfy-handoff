#!/usr/bin/env python3
"""gen-bank-count.py — deterministic theme-bank counters (no LLM, no network).

Single source of truth for how the gen-idle / gen-theme jobs count themes.
State tags in work/hermes/gen_bank.md:
  - [open] ...            consumable
  - [open mode=...]      consumable (exploration frame)  <- also counted
  - [blocked <reason>]    NOT executable -> excluded from every count
  - [done YYYY-MM-DD]     consumed
Output (one line, order fixed, no timestamps):
  open=<n> blocked=<n> inflight=<0|1> avail=<n> queue=<n>
  avail  = open rows (i.e. anything not [blocked]/[done]), INCLUDING the one in flight (depletion gate)
  queue  = avail minus the in-flight batch's theme                       (new-batch gate)
Whether an open row is really runnable is decided by the job's own rules (models without a
direct template fall back to Pi); [blocked] is the marker humans/jobs use for "cannot run".
"""
import json
import os
import re
import sys

BANK = "/home/ai/work/hermes/gen_bank.md"
STATE = os.path.expanduser("~/.hermes-patched/state/gen-monitor/gen_batch_state.json")

open_rows = 0
blocked_rows = 0
try:
    with open(BANK, encoding="utf-8") as fh:
        for line in fh:
            if line.startswith("- [open"):
                open_rows += 1
            elif line.startswith("- [blocked"):
                blocked_rows += 1
except OSError as exc:
    print(f"open=0 blocked=0 inflight=0 avail=0 queue=0 err={exc}", flush=True)
    sys.exit(0)

inflight = 0
if os.path.exists(STATE):
    inflight = 1

avail = open_rows  # [blocked ...] lines never match "- [open", so they are already excluded
queue = max(0, avail - inflight)
print(f"open={open_rows} blocked={blocked_rows} inflight={inflight} avail={avail} queue={queue}")
