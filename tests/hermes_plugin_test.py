"""Exercise the actual Python -> Node -> manager boundary with no GPU."""
import importlib.util
import json
import os
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from tempfile import TemporaryDirectory
from threading import Event, Thread, get_ident
from types import SimpleNamespace
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("comfy_handoff", ROOT / "hermes/comfy-handoff/__init__.py")
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)


class Registry:
    def __init__(self):
        self.tools = {}

    def register_tool(self, **tool):
        self.tools[tool["name"]] = tool

    def register_command(self, name, handler, **kwargs):
        if name == "comfy":
            self.command = handler
        if name == "comfy-status":
            self.busy_status = handler
            self.busy_policy = kwargs.get("busy_policy")
        if name == "offload":
            self.offload_command = handler


class Manager(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.headers.get("Authorization") != "Bearer test-token":
            return self.send_error(401)
        host = self.server
        if self.path == "/comfy/object_info":
            data = {"Fixture": {"input": {"required": {"prompt": ["STRING", {}]}, "optional": {"seed": ["INT", {}]}},
                                "output": ["IMAGE"], "output_node": True}}
        elif self.path == "/offload":
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            host.offload = {"id": body["id"], "modelId": body["modelId"], "expiresAt": 9999999999999,
                            "state": "offloaded"}
            data = host.offload.copy()
        elif self.path.startswith("/offload?"):
            data = host.offload.copy()
        elif self.path in ("/offload/finish", "/offload/cancel") and self.command == "POST":
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            host.offload_controls.append((self.path, body))
            host.offload["state"] = "cancelling" if self.path.endswith("/cancel") else "complete"
            data = host.offload.copy()
        elif self.path == "/generate":
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            host.posts.append(body)
            host.state = {"id": body["id"], "state": "running", "phase": "generating"}
            data = host.state.copy()
            host.accepted.set()
        elif self.path.split("?")[0] == "/status":
            data = host.state.copy()
            if data.get("managerPhase") == "generation":
                host.closing.set()
        elif self.path.startswith("/comfy/view?"):
            data = b"generated image"
        elif self.path == "/llama/models":
            # Model resolution probe: no resident models, so the client keeps COMFY_MODEL_ID.
            data = {"object": "list", "data": host.models}
        elif self.path == "/connect":
            op = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            host.connects.append(op)
            host.state["modelOperation"] = {"id": op["operationId"], "operation": "connect",
                                            "model": op["modelId"], "state": "complete"}
            data = {"operationId": op["operationId"]}
        elif self.path in ("/recover", "/cancel"):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            host.controls.append((self.path, body["id"]))
            host.state.update(state="cancelled" if self.path == "/cancel" else "complete")
            data = host.state
        else:
            host.unexpected.append(self.path)
            return self.send_error(404)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(data if isinstance(data, bytes) else json.dumps(data).encode())

    do_POST = do_GET


class OffloadPolicyTest(unittest.TestCase):
    def test_session_and_allowlist_both_required_before_middleware(self):
        agent = SimpleNamespace(valid_tool_names=["terminal"], session_id="local")
        calls = []

        def middleware(agent, **kwargs):
            calls.append("guard")
            return SimpleNamespace(result=kwargs["execute"](kwargs["function_args"]), blocked=False)

        def handler(name, args, task_id, **kwargs):
            calls.append((name, task_id, kwargs["session_id"]))
            return '{"exit_code":1}'

        modules = {
            "agent.prompt_cache_scope": SimpleNamespace(conversation_id=lambda _: "conversation"),
            "agent.session_worktrees": SimpleNamespace(_calling_agent=SimpleNamespace(get=lambda: agent)),
            "agent.tool_executor": SimpleNamespace(_run_agent_tool_execution_middleware=middleware),
            "tools.arg_validation": SimpleNamespace(check_tool_args=lambda entry, args: (
                None if "command" in args else "command required", [], "")),
            "tools.calls": SimpleNamespace(_AGENT_LOOP_TOOLS=set(), _LEGACY_TOOL_ALIASES={},
                                           handle_function_call=handler),
            "tools.context": SimpleNamespace(hosted_tool_refusal=lambda name: None, is_interrupted=lambda: False),
            "tools.registry": SimpleNamespace(registry=SimpleNamespace(get_entry=lambda name: object())),
        }
        tool = {"name": "terminal", "arguments": {"command": "true"}}
        with patch.dict(sys.modules, modules), patch.dict(os.environ, COMFY_VRAM_OFFLOAD_TOOLS=""):
            check, _ = plugin._nested_tools("task", Event())
            with self.assertRaises(ValueError):
                check([tool])
            os.environ["COMFY_VRAM_OFFLOAD_TOOLS"] = "terminal,other"
            check, execute = plugin._nested_tools("task", Event())
            for invalid in [dict(tool, name="other"), dict(tool, arguments={}),
                            dict(tool, arguments={"command": "true", "background": True})]:
                with self.assertRaises(ValueError):
                    check([invalid])
            self.assertEqual(calls, [])
            self.assertTrue(execute(tool)["isError"])
            self.assertEqual(calls, ["guard", ("terminal", "task", "local")])


class PluginTest(unittest.TestCase):
    def setUp(self):
        (ROOT / "work").mkdir(exist_ok=True)
        tmp = TemporaryDirectory(dir=ROOT / "work")
        self.addCleanup(tmp.cleanup)
        self.project = Path(tmp.name)
        self.host = host = ThreadingHTTPServer(("127.0.0.1", 0), Manager)
        host.state = {"state": "idle"}
        host.closing = Event()
        host.controls, host.offload_controls, host.connects, host.models = [], [], [], []
        host.posts, host.unexpected, host.accepted = [], [], Event()
        self.addCleanup(host.server_close)
        Thread(target=host.serve_forever, daemon=True).start()
        self.addCleanup(host.shutdown)
        env = patch.dict(os.environ, COMFY_PROJECT_ROOT=tmp.name, COMFY_MODEL_ID="fixture",
                         COMFY_MANAGER_TOKEN="test-token", COMFY_POLL_MS="20",
                         COMFY_MANAGER_URL=f"http://127.0.0.1:{host.server_port}")
        env.start()
        self.addCleanup(env.stop)
        interrupt = patch.dict(sys.modules, {"tools.context": SimpleNamespace(is_interrupted=lambda: False)})
        interrupt.start()
        self.addCleanup(interrupt.stop)
        self.ctx = Registry()
        plugin.register(self.ctx)
        self.workflow = {"1": {"class_type": "Fixture", "inputs": {"prompt": "test"}}}
        (self.project / "test.json").write_text(json.dumps(self.workflow))

    def test_readiness_diagnostics_and_repair(self):
        self.host.state.update(managerPhase="llm_ready", inferenceRequests=0)
        self.host.models = [{"id": "fixture", "status": "loaded"}]
        def command(arg):
            return json.loads(self.ctx.command(arg))
        self.assertTrue(command("wait-ready 2")["ready"])
        self.assertEqual(command("doctor")["comfyNodes"], 1)
        self.assertEqual(command("repair")["action"], "none")
        self.host.state.update(managerPhase="generation", state="running")
        self.assertIn("busy", command("repair")["error"])
        self.host.state.update(managerPhase="paused", state="recovery_required", id="broken")
        self.assertEqual(command("repair")["id"], "broken")
        self.assertEqual(self.host.controls, [("/recover", "broken")])
        self.assertEqual(self.host.connects, [])

    def test_registration_and_commands(self):
        self.assertEqual(set(self.ctx.tools), {"comfy_generate", "comfy_workflow", "comfy_model", "vram_offload"})
        for name, tool in self.ctx.tools.items():
            self.assertEqual(tool["schema"]["name"], name)
            self.assertEqual(tool["schema"]["parameters"]["type"], "object")
        self.assertNotIn("preview", self.ctx.tools["comfy_generate"]["schema"]["parameters"]["properties"])
        self.assertEqual(self.ctx.busy_policy, "dispatch")
        self.assertIn("idle", self.ctx.busy_status(""))
        self.assertIn("idle", self.ctx.command("status"))
        self.assertIn("fixture", self.ctx.command("connect"))
        self.assertNotIn("test-token", self.ctx.command("status"))
        self.assertIn("Fixture", self.ctx.tools["comfy_workflow"]["handler"]({"action": "nodes"}))
        invalid = self.ctx.tools["comfy_generate"]["handler"]({"paths": "test.json"})
        self.assertIn("Invalid arguments", invalid)
        self.assertIn("locally", self.ctx.command("status", platform="telegram"))
        self.ctx.command("cancel wrong")
        self.ctx.command("tool comfy_generate")
        self.assertEqual(self.host.unexpected, [])
        self.assertEqual(self.host.posts, [])

    def test_offload_refuses_unavailable_hermes_dispatch(self):
        context = SimpleNamespace(is_interrupted=lambda: False, is_thread_interrupted=lambda tid: False,
                                  set_interrupt=lambda *args, **kwargs: None, get_interrupt_reason=lambda: None)
        with patch.dict(sys.modules, {"tools.context": context}), patch.object(
                plugin, "_nested_tools", side_effect=ImportError):
            result = json.loads(self.ctx.tools["vram_offload"]["handler"]({
                "duration_seconds": 1, "tools": [{"name": "terminal", "arguments": {"command": "true"}}],
            }))
        self.assertIn("cannot run nested offload tools", json.dumps(result))
        self.assertEqual(self.host.unexpected, [])
        self.assertEqual(self.host.posts, [])

    def test_offload_executes_on_hermes_worker(self):
        worker = get_ident()
        validated = []
        calls = []

        def execute(tool):
            self.assertEqual(get_ident(), worker)
            self.assertEqual(self.host.offload["state"], "offloaded")
            calls.append(tool["arguments"]["value"])
            return {"isError": False, "output": tool["arguments"]["value"]}

        context = SimpleNamespace(is_interrupted=lambda: False, is_thread_interrupted=lambda tid: False,
                                  set_interrupt=lambda *args, **kwargs: None, get_interrupt_reason=lambda: None)
        with patch.dict(sys.modules, {"tools.context": context}), patch.object(
                plugin, "_nested_tools", return_value=(validated.extend, execute)) as nested:
            result = json.loads(self.ctx.tools["vram_offload"]["handler"]({
                "duration_seconds": 5, "tools": [
                    {"name": "fixture_tool", "arguments": {"value": value}} for value in ("one", "two")
                ],
            }, task_id="fixture-task"))
        nested.assert_called_once()
        self.assertEqual(nested.call_args.args[0], "fixture-task")
        self.assertEqual([tool["arguments"]["value"] for tool in validated], ["one", "two"])
        self.assertEqual(calls, ["one", "two"])
        self.assertTrue(result["model_restored"])
        self.assertEqual([tool["output"] for tool in result["results"]], calls)

    def test_gateway_uses_shared_manager_commands(self):
        source = SimpleNamespace(platform="telegram", user_id="42", chat_type="dm")
        with patch.dict(os.environ, COMFY_GATEWAY_USERS="telegram:42"):
            self.assertIn("idle", self.ctx.command("", platform="telegram", source=source))
            self.assertIsNone(json.loads(self.ctx.offload_command("status", platform="telegram", source=source))["offload"])
            self.host.state = {"state": "running", "id": "run"}
            self.ctx.command("cancel run", platform="telegram", source=source)
            self.assertEqual(self.host.controls, [("/cancel", "run")])

    def test_control_requires_matching_id_and_state(self):
        self.host.state = {"id": "job", "state": "running"}
        self.ctx.command("cancel other")
        self.ctx.command("recover job")
        self.assertEqual(self.host.controls, [])
        self.ctx.command("cancel job")
        self.host.state.update(state="recovery_required")
        self.ctx.command("recover job")
        self.assertEqual(self.host.controls, [("/cancel", "job"), ("/recover", "job")])

    def test_pending_and_forget_preserve_active_run_and_allow_stale_cleanup(self):
        def require_recovery():
            if self.host.accepted.wait(5):
                self.host.state.update(state="recovery_required")

        Thread(target=require_recovery, daemon=True).start()
        generate = self.ctx.tools["comfy_generate"]["handler"]
        run_id = json.loads(generate({"path": "test.json"}))["id"]

        def command(args):
            return json.loads(self.ctx.command(args))

        self.assertEqual(command("pending")["pending"]["id"], run_id)
        self.assertIn("does not match", command("forget other")["error"])
        self.assertIn("still tracked", command("forget " + run_id)["error"])
        self.assertEqual(command("pending")["pending"]["id"], run_id)

        self.host.state = {"id": "newer-run", "state": "complete"}
        self.assertEqual(command("forget " + run_id), {"forgotten": run_id, "scope": "local"})
        self.assertIsNone(command("pending")["pending"])
        self.assertEqual(self.host.controls, [])
        self.assertEqual(len(self.host.posts), 1)

    def test_offload_commands_use_lease_id_and_require_held_finish(self):
        self.host.offload = {"id": "lease-1", "modelId": "fixture", "expiresAt": 9999999999999,
                             "state": "offloaded", "mode": "running"}
        self.host.state.update(offload=self.host.offload, managerPhase="offload")

        def command(args):
            return json.loads(self.ctx.offload_command(args))

        self.assertEqual(command("status")["offload"]["id"], "lease-1")
        self.assertIn("error", command("cancel other"))
        self.assertIn("/offload cancel lease-1", command("finish lease-1")["error"])
        self.host.offload.update(state="recovery_required")
        self.assertIn("/comfy recover lease-1", command("cancel lease-1")["error"])
        self.host.offload.update(state="complete")
        self.assertIn("complete", command("finish lease-1")["error"])
        self.host.offload.update(state="offloaded")
        self.assertEqual(self.host.offload_controls, [])

        self.assertEqual(command("cancel lease-1")["state"], "cancelling")
        self.host.offload.update(state="offloaded", mode="held")
        self.assertEqual(command("finish lease-1")["state"], "complete")
        self.assertEqual(self.host.offload_controls, [
            ("/offload/cancel", {"id": "lease-1"}),
            ("/offload/finish", {"id": "lease-1", "requireHeld": True}),
        ])
        self.assertEqual(self.host.unexpected, [])

    def test_status_distinguishes_restored_model_and_ram(self):
        self.host.state.update(ram={"freeMiB": 100, "availableMiB": 500, "totalMiB": 900},
                               modelOperation={"state": "failed", "model": "broken", "restoredModel": "resident"})
        status = self.ctx.command("status")
        self.assertIn("Model: resident", status)
        self.assertIn("RAM free: 100 / 900 MiB", status)
        self.assertIn("RAM available: 500 MiB", status)

    def test_switch_sends_explicit_model_even_with_a_resident_model(self):
        self.host.models = [{"id": "resident", "status": "loaded"}]
        result = json.loads(self.ctx.command("switch requested"))
        self.assertIn("Select the same model in Hermes", result["selectionHint"])
        self.assertEqual(result["modelOperation"]["model"], "requested")
        self.assertEqual([op["modelId"] for op in self.host.connects], ["requested"])
        self.assertEqual(self.host.unexpected, [])

    def test_shared_preset_batch_is_one_request_with_distinct_seeds(self):
        presets = self.project / ".comfy-handoff"
        presets.mkdir()
        self.workflow["1"]["inputs"]["seed"] = 1
        (self.project / "test.json").write_text(json.dumps(self.workflow))
        (presets / "presets.json").write_text(json.dumps({"version": 1, "presets": {
            "fixture": {"workflow": "test.json", "inputs": {
                "seed": {"nodeId": "1", "input": "seed", "type": "integer"}
            }}
        }}))
        def finish():
            if self.host.accepted.wait(5):
                self.host.state.update(state="complete")
        Thread(target=finish, daemon=True).start()
        generate = self.ctx.tools["comfy_generate"]["handler"]
        self.assertIn("error", json.loads(generate({"path": "test.json", "count": 2})))
        result = json.loads(generate({"preset": "fixture", "count": 3, "inputs": {"seed": 12}}))
        self.assertEqual(result["state"], "complete")
        self.assertEqual(len(self.host.posts), 1)
        self.assertEqual([w["1"]["inputs"]["seed"] for w in self.host.posts[0]["workflows"]], [12, 13, 14])

    def test_wait_until_gate_reopens(self):
        def finish():
            if self.host.accepted.wait(5):
                self.host.state.update(state="complete", managerPhase="generation")
                if self.host.closing.wait(5):
                    self.host.state.update(managerPhase="llm_ready")
        Thread(target=finish, daemon=True).start()
        result = self.ctx.tools["comfy_generate"]["handler"]({"path": "test.json"})
        self.assertIn("llm_ready", result)
        self.assertEqual(len(self.host.posts), 1)

    def test_recovery_and_competing_generation(self):
        def recover():
            if self.host.accepted.wait(5):
                self.host.state.update(state="recovery_required")
        Thread(target=recover, daemon=True).start()
        generate = self.ctx.tools["comfy_generate"]["handler"]
        result = json.loads(generate({"path": "test.json"}))
        self.assertEqual(result["state"], "recovery_required")
        self.assertIn("error", json.loads(generate({"path": "test.json"})))
        self.assertEqual(len(self.host.posts), 1)
        self.ctx.command("recover " + result["id"])
        self.assertIn("complete", self.ctx.command("resume"))
        self.assertFalse(list(self.project.rglob("manager-run.json")))

    def test_interrupt_resume(self):
        with patch.object(plugin, "_interrupted", self.host.accepted.is_set):
            result = self.ctx.tools["comfy_generate"]["handler"]({"path": "test.json"})
        self.assertIn("resume", result)
        self.assertEqual(len(self.host.posts), 1)
        self.assertEqual(self.host.posts[0]["workflows"], [self.workflow])
        self.assertEqual(self.host.posts[0]["modelId"], "fixture")
        self.host.state.update(id="other", state="complete")
        self.assertIn("error", json.loads(self.ctx.command("resume")))
        self.host.state.update(id=self.host.posts[0]["id"], state="complete", completed=[{"promptId": "one", "outputs": [
            {"nodeId": "1", "filename": "result.png", "subfolder": "", "type": "output"}]}])
        result = self.ctx.command("resume")
        self.assertIn("complete", result)
        self.assertEqual(next(self.project.rglob("*.png")).read_bytes(), b"generated image")
        self.assertEqual(len(self.host.posts), 1)
        self.assertEqual(self.host.unexpected, [])


if __name__ == "__main__":
    unittest.main()
