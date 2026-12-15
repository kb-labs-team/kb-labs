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
    def test_installed_cli_uses_configured_gateway_and_rejects_local_only_project(self):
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
            elif Path(cwd).name == "local-only-project":
                payload = {"ok": False, "error": {"code": "KB_PROJECT_UNKNOWN",
                           "message": "The project prj_local is not in the registry.",
                           "hint": 'Register it with "kb project add prj_local".'}}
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
        self.assertEqual(len(workflow_calls), 7)
        self.assertEqual(workflow_calls[0][0][1:], workflow_calls[1][0][1:])
        self.assertIn("--gateway-url", workflow_calls[0][0])
        self.assertNotEqual(workflow_calls[0][2].get("KB_HOME"), workflow_calls[1][2].get("KB_HOME"))
        self.assertTrue(any(call[0][1:4] == ["project", "remove", "prj_host"] for call in calls))
        self.assertEqual({call[2]["KB_JOURNEY_GATEWAY_FAULT"] for call in workflow_calls[2:6]},
                         {"identity", "root", "status", "unavailable"})
        self.assertNotEqual(workflow_calls[6][2].get("KB_HOME"), workflow_calls[0][2].get("KB_HOME"))


if __name__ == "__main__":
    unittest.main()
