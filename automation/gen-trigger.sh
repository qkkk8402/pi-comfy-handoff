#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
exec python3 - "$script_dir" <<'PY'
import json
import os
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo


def run(*command, timeout=15):
    return subprocess.run(command, check=True, timeout=timeout, text=True, stdout=subprocess.PIPE).stdout


def manager_is_quiet(cli):
    try:
        result = json.loads(run("node", str(cli), "status"))["result"]
        return (
            result.get("managerPhase") == "llm_ready"
            and type(result.get("inferenceRequests")) is int
            and result["inferenceRequests"] == 0
            and result.get("waitingInference", 0) == 0
            and result.get("state") in {"idle", "complete", "failed", "cancelled"}
            and (result.get("offload") or {}).get("state", "complete") == "complete"
        )
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError) as exc:
        print(f"Cannot determine Manager activity: {exc}", file=sys.stderr)
        return False


def record_busy(path, now):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(f"{now}\n")
            stream.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def batch_state(state_dir, today):
    state = state_dir / "gen_batch_state.json"
    if state.is_file():
        record = json.loads(state.read_text(encoding="utf-8"))
        done, target = record["done"], record["target"]
        if type(done) is not int or type(target) is not int or done < 0 or target <= 0:
            raise ValueError("gen_batch_state.json requires nonnegative done and positive target")
        return "done" if done >= target else f"resume {done}/{target}"

    completed = state_dir / "gen_done.json"
    if completed.is_file() and json.dumps(today) in completed.read_text(encoding="utf-8"):
        return "done"
    return "none"


def main():
    script_dir = Path(sys.argv[1])
    cli = script_dir.parent / "dist" / "src" / "hermes.js"
    state_dir = Path(os.environ["COMFY_GEN_STATE_DIR"])
    state_dir.mkdir(parents=True, exist_ok=True)
    now = int(time.time())
    marker = state_dir / "last_busy"
    quiet = manager_is_quiet(cli)
    try:
        last_busy = int(marker.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        last_busy = None
    if not quiet or last_busy is None:
        last_busy = now
        record_busy(marker, now)

    chat_active = run("python3", str(script_dir / "gen-chat-active.py")).strip()
    counts = dict(field.split("=", 1) for field in run("python3", str(script_dir / "gen-bank-count.py")).split())
    today = datetime.now(ZoneInfo(os.environ.get("COMFY_GEN_TZ", "Asia/Tokyo"))).date().isoformat()
    batch = batch_state(state_dir, today)
    idle = int(quiet and chat_active == "0" and now - last_busy >= 2700)
    print(f"idle={idle} pending={counts['queue']} blocked={counts['blocked']} batch={batch}")


try:
    main()
except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as exc:
    print(f"Generation monitor failed: {exc}", file=sys.stderr)
    sys.exit(1)
PY
