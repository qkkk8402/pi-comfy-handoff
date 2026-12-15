"""Hermes CLI adapter. The shared Node client owns the manager protocol."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time

_CLIENT = Path(__file__).resolve().parents[2] / "dist/src/hermes.js"
_USAGE = "/comfy status | connect | resume | cancel <id> | recover <id>"
_LOCAL = {"cli", "tui", "local", "desktop"}


def _interrupted():
    from tools.context import is_interrupted
    return is_interrupted()


def _json(value):
    return json.dumps(value, ensure_ascii=False)


def _run(command, args=None):
    root = Path(os.environ.get("COMFY_PROJECT_ROOT", ""))
    if not root.is_absolute() or not root.is_dir():
        return _json({"error": "Set COMFY_PROJECT_ROOT to an absolute project directory."})
    payload = _json(args).encode() if args is not None else b""
    status_deadline = time.monotonic() + 3 if command == ["status"] else None
    with subprocess.Popen(["node", str(_CLIENT), *command], cwd=root,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        try:
            while True:
                try:
                    output, _ = child.communicate(payload, timeout=0.25)
                    break
                except subprocess.TimeoutExpired:
                    payload = None
                    if status_deadline and time.monotonic() >= status_deadline:
                        return _json({"error": "VRAM manager status timed out."})
                    if args is not None and _interrupted():
                        return _json({"error": "Wait interrupted. Check /comfy status and /comfy resume. "
                                              "No host cancellation was sent."})
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
    lines = output.splitlines()
    message = json.loads(lines[-1]) if lines else {}
    if "error" in message:
        return _json(message)
    if child.returncode or "result" not in message:
        return _json({"error": "Comfy client exited without a result. Check /comfy status."})
    result = message["result"]
    if isinstance(result, dict) and result.get("state") == "recovery_required":
        # A subsequent completion can fail while the host has inference paused.
        print("Comfy recovery required. Run /comfy status, then /comfy recover <id> "
              "if needed, and /comfy resume.", file=sys.stderr, flush=True)
    return _json(result)


def _invoke(command, args=None):
    try:
        return _run(command, args)
    except (OSError, ValueError) as exc:
        return _json({"error": str(exc)})


def _handler(name):
    def call(args, **kwargs):
        return _invoke(["tool", name], args)
    return call


def _command(raw_args="", *, platform="cli"):
    if platform not in _LOCAL:
        return "Comfy handoff commands are available locally only."
    parts = raw_args.split() or ["status"]
    if (len(parts) == 1 and parts[0] in ("status", "resume", "connect")) or (
            len(parts) == 2 and parts[0] in ("cancel", "recover")):
        return _invoke(parts)
    return _USAGE


def _status(raw_args="", *, platform="cli"):
    return _command("status", platform=platform)


def register(ctx):
    if not _CLIENT.is_file():
        raise RuntimeError("Build pi-comfy-handoff with npm run build before enabling the plugin.")
    schemas = json.loads(subprocess.check_output(["node", str(_CLIENT), "schemas"], timeout=15))
    for schema in schemas:
        name = schema["name"]
        ctx.register_tool(name=name, toolset="comfy_handoff", schema=schema,
                          handler=_handler(name), default_platforms=("cli",))
    ctx.register_command("comfy", handler=_command, args_hint=_USAGE.removeprefix("/comfy "),
                         description="Control ComfyUI handoff and resume downloads")
    # Hermes applies busy_policy to the entire command, including all subcommands.
    ctx.register_command("comfy-status", handler=_status, busy_policy="dispatch",
                         description="Check VRAM manager status during a running turn")
