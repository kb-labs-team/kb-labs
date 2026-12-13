import json
from pathlib import Path
import sys
import tempfile
import unittest
import signal
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).parent))
import native_launcher
from native_launcher import promote_runner_reports, runner_environment, selected_native_runners


def plan_for(selector="agent:commit"):
    return {
        "selection": ["S-261.2"],
        "steps": ["candidate-installed"],
        "prerequisiteSteps": ["install"],
        "prerequisiteFlows": ["host"],
        "selectedOwningSteps": {"install": ["S-261.2"]},
        "capabilities": ["installer"],
        "selectedOwningStepsByRunner": {selector: {"install": ["S-261.2"]}},
        "selectedOwningSourcesByRunner": {
            selector: {"install": {"S-261.2": ["e2e/journey/runner.py:1800"]}},
        },
        "runners": [selector],
    }


class NativeRunnerDispatchTests(unittest.TestCase):
    def test_native_default_selection_requests_claimed_release_steps(self):
        script = Path(__file__).with_name("native-run.sh").read_text(encoding="utf-8")
        self.assertIn("--claimed-release-step-ids local", script)
        self.assertIn("KB_JOURNEY_CASES=\"$(python3 e2e/journey/select_from_cases.py", script)

    def test_signal_handler_only_records_request(self):
        runner = Mock()
        with patch.object(native_launcher, "_ACTIVE_RUNNER", runner), \
             patch.object(native_launcher, "_PENDING_SIGNAL", None):
            native_launcher._handle_native_signal(signal.SIGTERM, None)
            runner.poll.assert_not_called()
            runner.wait.assert_not_called()
            runner.signal_owned_group.assert_not_called()
            self.assertEqual(native_launcher._PENDING_SIGNAL, signal.SIGTERM)

    def test_dispatch_uses_registered_frontdoor_and_selected_case_ownership(self):
        plan = plan_for()
        runner = selected_native_runners(plan)[0]
        with tempfile.TemporaryDirectory(prefix="native-journey-report-") as temporary:
            env = runner_environment(plan, runner, {"KB_JOURNEY_SERVICE_PROFILE": "nightly"}, Path(temporary))
            self.assertEqual(env["KB_JOURNEY_RUNNER_SELECTOR"], "agent:commit")
            self.assertEqual(env["KB_JOURNEY_FRONT_DOOR"], "agent")
            self.assertEqual(env["KB_JOURNEY_CASES"], "S-261.2")
            self.assertEqual(env["KB_JOURNEY_SELECTED_STEPS"], "candidate-installed")
            self.assertEqual(json.loads(env["KB_JOURNEY_SELECTED_COMPLETION_OWNERS"]),
                             {"install": ["S-261.2"]})
            self.assertEqual(json.loads(env["KB_JOURNEY_SELECTED_OWNING_SOURCES"]),
                             {"install": {"S-261.2": ["e2e/journey/runner.py:1800"]}})
            self.assertNotIn("KB_JOURNEY_SERVICE_PROFILE", env)
            self.assertTrue(Path(env["KB_JOURNEY_INVOCATIONS"]).is_dir())

    def test_dispatch_rejects_secured_mode_in_native_local_lane(self):
        with self.assertRaisesRegex(ValueError, "runner mode is secured"):
            selected_native_runners(plan_for("agent-secured:commit"))

    def test_dispatch_rejects_marketplace_registry_lane(self):
        with self.assertRaisesRegex(ValueError, "marketplace-registry"):
            selected_native_runners(plan_for("service-marketplace-registry:local"))

    def test_dispatch_refuses_selected_runner_without_case_owners(self):
        plan = plan_for()
        plan["selectedOwningStepsByRunner"]["agent:commit"] = {}
        with self.assertRaisesRegex(ValueError, "no owning steps"):
            selected_native_runners(plan)

    def test_promoted_reports_land_in_existing_matrix_input_with_selector_identity(self):
        with tempfile.TemporaryDirectory(prefix="native-report-promotion-") as temporary:
            root = Path(temporary)
            source = root / "selector-report"
            output = root / "matrix-input"
            source.mkdir()
            report = source / "service-local.json"
            report.write_text('{"status":"PASS"}\n', encoding="utf-8")
            promoted = promote_runner_reports(source, output, "agent:commit", "run-123", 0)
            self.assertEqual(len(promoted), 1)
            self.assertEqual(promoted[0].name, "service-local-native-macos-agent-commit-run-123.json")
            value = json.loads(promoted[0].read_text(encoding="utf-8"))
            self.assertEqual(value["status"], "PASS")
            self.assertEqual(value["nativeExecution"], {
                "runId": "run-123", "runnerSelector": "agent:commit", "exitCode": 0,
            })


if __name__ == "__main__":
    unittest.main()
