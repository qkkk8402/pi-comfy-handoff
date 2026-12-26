"""Test Hermes slash commands without requiring a manager or GPU."""

import importlib.util
import json
import os
from types import SimpleNamespace
from pathlib import Path
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("comfy_handoff", ROOT / "hermes/comfy-handoff/__init__.py")
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)


class Registry:
    def __init__(self):
        self.commands = {}

    def register_command(self, name, handler, **options):
        self.commands[name] = handler, options


class HermesCommands(unittest.TestCase):
    def test_status_formats_work_and_recovery(self):
        state = {
            "state": "recovery_required",
            "id": "run-1",
            "phase": "restoring_llm",
            "managerPhase": "paused",
            "inferenceRequests": 0,
            "vram": {"usedMiB": 1200, "totalMiB": 24000},
            "error": "Could not restore model",
            "completed": [{}],
        }
        with patch.object(plugin, "_invoke", return_value=json.dumps(state)) as invoke:
            output = plugin._command("status")
            for text in ("paused", "restoring_llm", "1200 / 24000 MiB", "Completed workflows: 1",
                         "Could not restore model", "/comfy recover run-1"):
                self.assertIn(text, output)
            self.assertEqual(json.loads(plugin._status("--json")), state)
            self.assertEqual(json.loads(plugin._command("status --json")), state)
            self.assertTrue(all(call.args == (["status"],) for call in invoke.call_args_list))
            self.assertEqual(invoke.call_count, 3)

    def test_status_preserves_errors(self):
        error = '{"error": "manager unreachable"}'
        with patch.object(plugin, "_invoke", return_value=error):
            self.assertEqual(plugin._status(), error)

    def test_command_forwarding(self):
        for raw_args in ("pending", "forget run-1", "wait-ready", "wait-ready 45", "repair", "models",
                         "switch model-1", "doctor", "resume", "resume run-1"):
            with self.subTest(raw_args=raw_args), patch.object(plugin, "_invoke") as invoke:
                self.assertEqual(plugin._command(raw_args), invoke.return_value)
                invoke.assert_called_once_with(raw_args.split())

    def test_busy_commands_forward_and_require_ids(self):
        with patch.object(plugin, "_invoke") as invoke:
            for handler, raw_args, expected in (
                (plugin._cancel_command, "run-1", ["cancel", "run-1"]),
                (plugin._offload_command, "", ["offload", "status"]),
                (plugin._offload_command, "finish lease-1", ["offload", "finish", "lease-1"]),
                (plugin._offload_command, "cancel lease-1", ["offload", "cancel", "lease-1"]),
            ):
                with self.subTest(raw_args=raw_args):
                    invoke.reset_mock()
                    self.assertEqual(handler(raw_args), invoke.return_value)
                    invoke.assert_called_once_with(expected)
            invoke.reset_mock()
            plugin._cancel_command("")
            plugin._offload_command("cancel")
            plugin._offload_command("status unexpected")
            invoke.assert_not_called()

    def test_gateway_requires_sender_context(self):
        with patch.object(plugin, "_invoke") as invoke:
            self.assertIn("locally", plugin._command("forget run-1", platform="telegram"))
            self.assertIn("locally", plugin._status(platform="telegram"))
            self.assertIn("locally", plugin._cancel_command("run-1", platform="telegram"))
            self.assertIn("locally", plugin._offload_command("finish lease-1", platform="telegram"))
            invoke.assert_not_called()

    @patch.dict(os.environ, COMFY_GATEWAY_USERS="telegram:42, discord:100", COMFY_GATEWAY_CHATS="")
    def test_gateway_checks_user_and_chat_for_every_entrypoint(self):
        source = SimpleNamespace(platform=SimpleNamespace(value="telegram"), user_id="42",
                                 chat_type="dm", chat_id="-99", is_bot=False)
        cases = [(plugin._command, "status", ["status"]),
                 (plugin._command, "models", ["models"]),
                 (plugin._status, "", ["status"]),
                 (plugin._cancel_command, "run", ["cancel", "run"]),
                 (plugin._offload_command, "cancel lease", ["offload", "cancel", "lease"])]
        with patch.object(plugin, "_invoke", return_value='{"state":"idle"}') as invoke:
            for handler, arg, expected in cases:
                handler(arg, platform="telegram", source=source)
                invoke.assert_called_once_with(expected)
                invoke.reset_mock()
                for attr, value in (("user_id", "43"), ("user_id", None), ("is_bot", True),
                                    ("chat_type", "group"), ("chat_type", None), ("platform", "discord")):
                    with patch.object(source, attr, value):
                        self.assertIn("denied", handler(arg, platform="telegram", source=source))
                invoke.assert_not_called()
            source.chat_type = "group"
            os.environ["COMFY_GATEWAY_CHATS"] = "telegram:-99"
            self.assertIn("idle", plugin._command("status", platform="telegram", source=source))
            invoke.assert_called_once_with(["status"])
            source.user_id = "43"
            self.assertIn("denied", plugin._command("status", platform="telegram", source=source))
            invoke.assert_called_once()

    def test_registration_preserves_busy_dispatch(self):
        ctx = Registry()
        with patch.object(plugin, "_CLIENT") as client, \
                patch.object(plugin.subprocess, "check_output", return_value=b"[]"):
            client.is_file.return_value = True
            plugin.register(ctx)
        self.assertNotIn("busy_policy", ctx.commands["comfy"][1])
        for command in ("comfy-status", "comfy-cancel", "offload"):
            self.assertEqual(ctx.commands[command][1]["busy_policy"], "dispatch")


if __name__ == "__main__":
    unittest.main()
