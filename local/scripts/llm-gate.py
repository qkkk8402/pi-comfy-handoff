#!/usr/bin/env python3
"""Ask the ComfyUI/llama manager whether the LLM is actually usable right now.

Why: on this single-GPU box the manager pauses LLM inference while it swaps models or runs a
generation. Hermes then sees `HTTP 503: LLM inference is paused while GPU models are switching
(generation operation is active)` and burns its full retry budget per request (measured 2026-12-15:
one image-review workflow logged 87 requests that failed all 3 attempts). Running this gate BEFORE
delegating image review - or before any batch of LLM work - turns those retries into one wait.

Usage:
  llm-gate.py                 # one shot; exit 0 = llm_ready and no queued requests
  llm-gate.py --wait [SEC]    # poll until ready (default 600s), exit 0 ready / 2 timed out
  llm-gate.py --json          # full status payload on stdout

Exit codes: 0 ready, 1 busy (one shot), 2 wait timed out, 3 manager unreachable.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time

MANAGER = os.environ.get("COMFY_MANAGER_URL", "http://192.168.0.158:8090")
TOKEN_SOURCE = "/home/ai/kick-pi-web.sh"


def manager_token() -> str:
    try:
        with open(TOKEN_SOURCE, encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                if "COMFY_MANAGER_TOKEN=" in line:
                    # the line is an inline env assignment (TOKEN=<val> PI_WEB_PASSWORD=<...> cmd ...),
                    # so the token is the run up to the first whitespace, unquoted.
                    raw = line.split("COMFY_MANAGER_TOKEN=", 1)[1].split()[0]
                    return raw.strip('"').strip("'")
    except OSError:
        pass
    raise SystemExit(f"no COMFY_MANAGER_TOKEN in {TOKEN_SOURCE}")


def status() -> dict:
    out = subprocess.run(
        ["curl", "-s", "-m", "10", "-H", f"Authorization: Bearer {manager_token()}", f"{MANAGER}/status"],
        capture_output=True, text=True, timeout=20,
    )
    if out.returncode != 0 or not out.stdout.strip():
        raise RuntimeError(f"manager unreachable: curl exit {out.returncode}")
    data = json.loads(out.stdout)
    if "error" in data:
        raise RuntimeError(f"manager /status error: {data['error']}")
    return data


def readiness(data: dict) -> tuple[bool, dict]:
    phase = data.get("managerPhase") or data.get("phase")
    queued = data.get("inferenceRequests")
    queued = queued if isinstance(queued, int) else -1
    ready = phase == "llm_ready" and queued == 0
    return ready, {"managerPhase": phase, "inferenceRequests": queued}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--wait", type=int, default=0, help="poll until ready for N seconds")
    ap.add_argument("--json", action="store_true", help="print the full status payload")
    ap.add_argument("--interval", type=int, default=10)
    args = ap.parse_args()

    deadline = time.time() + (args.wait if args.wait > 0 else 0)
    while True:
        try:
            data = status()
        except Exception as exc:
            print(f"llm-gate: {exc}", file=sys.stderr)
            if args.wait == 0 or time.time() >= deadline:
                return 3
            time.sleep(args.interval)
            continue
        ready, view = readiness(data)
        if args.json:
            print(json.dumps(data, ensure_ascii=False))
        print(json.dumps({"ready": ready, **view}, ensure_ascii=False))
        if ready:
            return 0
        if args.wait == 0 or time.time() >= deadline:
            return 1 if args.wait == 0 else 2
        time.sleep(min(args.interval, max(1, int(deadline - time.time()))))


if __name__ == "__main__":
    sys.exit(main())
