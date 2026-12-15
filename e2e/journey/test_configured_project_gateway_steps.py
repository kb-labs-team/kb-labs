from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from configured_project_gateway_steps import run_configured_project_gateway_step
from service_steps import Journey


class ConfiguredProjectGatewayStepsTest(unittest.TestCase):
    # case: S-198.14
    def test_configured_and_untrusted_gateway_use_journey_home(self):
        calls = []

        def fake_run(args, *, cwd, env, **kwargs):
            calls.append((args, Path(cwd), env))
            if env.get("KB_JOURNEY_GATEWAY_FAULT"):
                event = "identity" if env["KB_JOURNEY_GATEWAY_FAULT"] == "identity" else "project"
                Path(env["KB_JOURNEY_GATEWAY_EVIDENCE"]).write_text(json.dumps(event) + "\n")
                fault_code = ("KB_HOST_IDENTITY_MISMATCH" if event == "identity" else
                              "KB_RUNTIME_WORKFLOW_PROJECT_ID_REQUIRED")
                payload, code = {"ok": False, "error": {"code": fault_code, "message": "Rejected"}}, 1
            elif args[1:3] == ["project", "add"]:
                project_id = "prj_local" if Path(cwd).name == "local-only-project" else "prj_host"
                payload = {"ok": True, "data": {"project": {"id": project_id}}}
                code = 0
            elif args[1:3] == ["project", "remove"]:
                payload, code = {"ok": True, "data": {}}, 0
            elif Path(cwd).name == "project":
                payload = {"ok": False, "error": {"code": "KB_RUNTIME_WORKFLOW_PROJECT_ID_REQUIRED",
                           "message": "Project ID required",
                           "hint": "Use the configured Gateway without the override."}}
                code = 1
            else:
                payload, code = {"ok": True, "data": []}, 0
            return subprocess.CompletedProcess(args, code, json.dumps(payload), "")

        journey = Journey("local", "configured-project-gateway-fixture")
        run_configured_project_gateway_step(journey, "/installed/kb", platform_root="/installed/platform",
                                            gateway_url="http://127.0.0.1:4000", env={}, runner=fake_run)
        result = journey.result()
        self.assertEqual(result.status, "PASS", result.first_failure)
        workflow_calls = [call for call in calls if call[0][1] == "workflow"]
        self.assertEqual(len(workflow_calls), 6)
        self.assertIn("--gateway-url", workflow_calls[0][0])
        self.assertEqual(len([call for call in calls if call[0][1:3] == ["project", "remove"]]), 2)
        self.assertEqual({call[2]["KB_JOURNEY_GATEWAY_FAULT"] for call in workflow_calls[1:5]},
                         {"identity", "root", "status", "unavailable"})
        self.assertTrue(all(call[2].get("KB_HOME") == workflow_calls[0][2].get("KB_HOME")
                            for call in workflow_calls))


    def test_registered_project_is_removed_when_host_command_fails(self):
        calls = []

        def fake_run(args, *, cwd, env, **kwargs):
            calls.append(args)
            if args[1:3] == ["project", "add"]:
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                    "project": {"id": "prj_host"}}}), "")
            if args[1:3] == ["workflow", "runs"]:
                return subprocess.CompletedProcess(args, 1, "", "host unavailable")
            return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True}), "")

        journey = Journey("local", "configured-host-failure")
        run_configured_project_gateway_step(journey, "/installed/kb", platform_root="/installed/platform",
                                            gateway_url="http://127.0.0.1:4000", env={}, runner=fake_run)
        self.assertEqual(journey.result().status, "FAIL")
        self.assertEqual(len([args for args in calls if args[1:3] == ["project", "remove"]]), 2)


if __name__ == "__main__":
    unittest.main()
