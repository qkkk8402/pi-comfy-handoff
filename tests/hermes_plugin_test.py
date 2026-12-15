"""Exercise the actual Python -> Node -> manager boundary with no GPU."""
import importlib.util
import json
import os
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from tempfile import TemporaryDirectory
from threading import Event, Thread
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


class Manager(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.headers.get("Authorization") != "Bearer test-token":
            return self.send_error(401)
        host = self.server
        if self.path == "/comfy/object_info":
            data = {"Fixture": {"input": {"required": {"prompt": ["STRING", {}]}},
                                "output": ["IMAGE"], "output_node": True}}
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
        elif self.path == "/connect":
            op = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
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


class PluginTest(unittest.TestCase):
    def setUp(self):
        (ROOT / "work").mkdir(exist_ok=True)
        tmp = TemporaryDirectory(dir=ROOT / "work")
        self.addCleanup(tmp.cleanup)
        self.project = Path(tmp.name)
        self.host = host = ThreadingHTTPServer(("127.0.0.1", 0), Manager)
        host.state = {"state": "idle"}
        host.controls = []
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

    def test_registration_and_commands(self):
        self.assertEqual(set(self.ctx.tools), {"comfy_generate", "comfy_workflow", "comfy_model"})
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

    def test_control_requires_matching_id_and_state(self):
        self.host.state = {"id": "job", "state": "running"}
        self.ctx.command("cancel other")
        self.ctx.command("recover job")
        self.assertEqual(self.host.controls, [])
        self.ctx.command("cancel job")
        self.host.state.update(state="recovery_required")
        self.ctx.command("recover job")
        self.assertEqual(self.host.controls, [("/cancel", "job"), ("/recover", "job")])

    def test_wait_until_gate_reopens(self):
        def finish():
            if self.host.accepted.wait(5):
                self.host.state.update(state="complete", managerPhase="generation")
                if self.host.closing.wait(5):
                    self.host.state.update(managerPhase="llm_ready")
        self.host.closing = Event()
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
