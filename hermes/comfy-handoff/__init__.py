"""Hermes CLI adapter. The shared Node client owns the manager protocol."""
import json
import os
import queue
import selectors
import signal
from pathlib import Path
import subprocess
import sys
import threading
import time
from uuid import uuid4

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


def _nested_tools(task_id, cancelled):
    # The pinned Hermes executor binds the calling agent around ordinary tool
    # dispatch. Fail closed if the session scope or authorization API is absent.
    from agent.prompt_cache_scope import conversation_id
    from agent.session_worktrees import _calling_agent
    from agent.tool_executor import _run_agent_tool_execution_middleware
    from tools.arg_validation import check_tool_args
    from tools.calls import _AGENT_LOOP_TOOLS, _LEGACY_TOOL_ALIASES, handle_function_call
    from tools.context import hosted_tool_refusal
    from tools.registry import registry

    agent = _calling_agent.get()
    allowed = set(os.environ.get("COMFY_VRAM_OFFLOAD_TOOLS", "").replace(",", " ").split())
    excluded = _AGENT_LOOP_TOOLS | set(_LEGACY_TOOL_ALIASES) | {
        "tool_call", "tool_search", "tool_describe", "execute_code", "vram_offload",
    }

    def validate(tools):
        for tool in tools:
            name = tool["name"]
            if (name not in allowed or name in excluded or name.startswith("comfy_")
                    or agent is None or name not in (agent.valid_tool_names or ())
                    or hosted_tool_refusal(name) or (entry := registry.get_entry(name)) is None):
                raise ValueError(f"Tool is unavailable for VRAM offload: {name}")
            refusal, _, _ = check_tool_args(entry, tool["arguments"])
            if refusal is not None:
                raise ValueError(f"Invalid arguments for {name}: {refusal}")
            if name == "terminal" and tool["arguments"].get("background"):
                raise ValueError("VRAM offload requires foreground terminal commands.")

    def execute(tool):
        validate([tool])
        name, args = tool["name"], tool["arguments"]
        call_id = f"vram-offload-{uuid4().hex}"
        trace = []

        def dispatch(final_args):
            if cancelled.is_set() or _interrupted():
                return _json({"error": "VRAM offload tool interrupted."})
            if name == "terminal" and final_args.get("background"):
                return _json({"error": "VRAM offload requires foreground terminal commands."})
            return handle_function_call(
                name, final_args, task_id, tool_call_id=call_id,
                session_id=agent.session_id, conversation_id=conversation_id(agent),
                turn_id=getattr(agent, "_current_turn_id", "") or "",
                api_request_id=getattr(agent, "_current_api_request_id", "") or "",
                enabled_tools=list(agent.valid_tool_names),
                enabled_toolsets=getattr(agent, "enabled_toolsets", None),
                disabled_toolsets=getattr(agent, "disabled_toolsets", None),
                skip_pre_tool_call_hook=True, skip_tool_request_middleware=True,
                skip_tool_execution_middleware=True, tool_request_middleware_trace=trace,
            )

        result = _run_agent_tool_execution_middleware(
            agent, function_name=name, function_args=args, effective_task_id=task_id,
            tool_call_id=call_id, execute=dispatch, emit_tool_start=False,
            middleware_trace=trace,
        )
        if not isinstance(result.result, str):
            return {"isError": True, "output": "Hermes tool did not return text."}
        try:
            body = json.loads(result.result)
        except ValueError:
            body = {}
        failed = isinstance(body, dict) and (
            bool(body.get("error")) or body.get("success") is False
            or body.get("exit_code") not in (None, 0)
        )
        return {"isError": bool(result.blocked or failed), "output": result.result}

    return validate, execute


_CANCEL_REASON = "VRAM offload lease ended"


def _read_offload_messages(child, messages, worker_id, cancelled, executing):
    pending = b""
    signalled = False
    try:
        from tools.context import is_thread_interrupted, set_interrupt

        with selectors.DefaultSelector() as selector:
            selector.register(child.stdout, selectors.EVENT_READ)
            while True:
                if cancelled.is_set() and executing.is_set() and not is_thread_interrupted(worker_id):
                    set_interrupt(True, worker_id, reason=_CANCEL_REASON)
                if is_thread_interrupted(worker_id) and not signalled:
                    child.send_signal(signal.SIGINT)
                    signalled = True
                if not selector.select(timeout=0.1):
                    continue
                chunk = os.read(child.stdout.fileno(), 65536)
                if not chunk:
                    break
                pending += chunk
                while b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    message = json.loads(line)
                    if message.get("type") == "cancel":
                        cancelled.set()
                        signalled = True
                        if executing.is_set() and not is_thread_interrupted(worker_id):
                            set_interrupt(True, worker_id, reason=_CANCEL_REASON)
                    else:
                        messages.put(message)
    except (ImportError, OSError, ValueError, AttributeError):
        pass
    finally:
        messages.put(None)


def _offload(args, task_id):
    from tools.context import get_interrupt_reason, set_interrupt

    root = Path(os.environ.get("COMFY_PROJECT_ROOT", ""))
    if not root.is_absolute() or not root.is_dir():
        return _json({"error": "Set COMFY_PROJECT_ROOT to an absolute project directory."})
    messages = queue.Queue()
    cancelled = threading.Event()
    executing = threading.Event()
    execute = None
    with subprocess.Popen(["node", str(_CLIENT), "tool", "vram_offload"], cwd=root,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True) as child:
        reader = threading.Thread(target=_read_offload_messages,
                                  args=(child, messages, threading.get_ident(), cancelled, executing),
                                  daemon=True)
        reader.start()
        try:
            child.stdin.write((_json(args) + "\n").encode())
            child.stdin.flush()
            while (message := messages.get()) is not None:
                if "error" in message:
                    return _json(message)
                kind = message.get("type")
                if kind == "result":
                    return message["output"]
                try:
                    if cancelled.is_set() or _interrupted():
                        raise ValueError("VRAM offload tool interrupted.")
                    if kind == "validate":
                        if message["tools"]:
                            check, dispatch = _nested_tools(task_id, cancelled)
                            check(message["tools"])
                            execute = dispatch
                        response = {"isError": False, "output": ""}
                    elif kind == "execute" and execute is not None:
                        executing.set()
                        try:
                            response = execute(message)
                        finally:
                            executing.clear()
                    else:
                        raise ValueError("Unexpected Hermes offload tool request.")
                except ImportError:
                    response = {"isError": True, "output": "This Hermes version cannot run nested offload tools."}
                except Exception as exc:
                    response = {"isError": True, "output": str(exc)}
                try:
                    child.stdin.write((_json(response) + "\n").encode())
                    child.stdin.flush()
                except BrokenPipeError:
                    # The child may have already emitted its final result.
                    pass
            return _json({"error": "Comfy client exited without a result. Check /comfy status."})
        finally:
            try:
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                child.terminate()
                try:
                    child.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
            reader.join()
            if get_interrupt_reason() == _CANCEL_REASON:
                set_interrupt(False)


def _invoke(command, args=None):
    try:
        return _run(command, args)
    except (OSError, ValueError) as exc:
        return _json({"error": str(exc)})


def _handler(name):
    def call(args, **kwargs):
        if name == "vram_offload":
            try:
                return _offload(args, kwargs.get("task_id"))
            except (ImportError, OSError, ValueError) as exc:
                return _json({"error": str(exc)})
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
