from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


JOURNEY_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(JOURNEY_DIR))

from entrypoint import _write_partial_journey_result
from service_steps import Journey


class RunnerCrashReportingTests(unittest.TestCase):
    def test_receipt_digest_is_snapshotted_before_runner_cleanup(self):
        import entrypoint

        with tempfile.TemporaryDirectory(prefix="journey-receipt-snapshot-") as temporary:
            root = Path(temporary)
            runner = root / "runner.py"
            runner.write_text(
                "CLEAN_INSTALL_RECEIPT_DIGEST = None\n"
                "def main():\n    global CLEAN_INSTALL_RECEIPT_DIGEST\n"
                "    CLEAN_INSTALL_RECEIPT_DIGEST = 'f' * 64\n    return 0\n"
                "def cleanup():\n    global CLEAN_INSTALL_RECEIPT_DIGEST\n"
                "    CLEAN_INSTALL_RECEIPT_DIGEST = None\n",
                encoding="utf-8",
            )
            result = entrypoint.run_runner(runner, root / "summary.md", "local")
        self.assertEqual(result, 0)
        self.assertEqual(entrypoint.RUNNER_INSTALLED_RECEIPT_DIGEST, "f" * 64)

    def test_partial_journey_merge_preserves_e2e_and_journey_claims(self):
        with tempfile.TemporaryDirectory() as directory:
            report_path = Path(directory) / "service-local.json"
            report_path.write_text(json.dumps({
                "status": "FAIL",
                "steps": [],
                "case_run": {"claims": [
                    {"claimId": "S-055.2", "kind": "e2e", "status": "FAIL"},
                ]},
            }), encoding="utf-8")
            journey = Journey("local", "partial-merge-test")
            journey.step("Studio Journey owner", "studio", lambda: None, cases=("S-055.2",))

            _write_partial_journey_result(report_path, journey, env={})
            saved = json.loads(report_path.read_text(encoding="utf-8"))

        self.assertEqual(saved["case_run"]["claims"], [
            {"claimId": "S-055.2", "kind": "e2e", "status": "FAIL"},
            {"claimId": "S-055.2", "kind": "journey", "status": "PASS"},
        ])

    def _run_runner(self, body: str, *, limit_output: bool = False, cleanup_failure: bool = False,
                    selected: bool = False, crash_before_journey: bool = False,
                    initialize_journey_in_main: bool = False):
        temporary = tempfile.TemporaryDirectory(prefix="journey-crash-report-")
        root = Path(temporary.name)
        home = root / "home"
        home.mkdir()
        runner = root / "injected_runner.py"
        mode, claim = ("secured", "S-268.1") if selected else ("local", "S-010.8")
        runner.write_text(
            ("raise RuntimeError('injected early exception')\n" if crash_before_journey else
             "from service_steps import Journey\n"
             + ("CASE_JOURNEY = None\n" if initialize_journey_in_main else
                f"CASE_JOURNEY = Journey({mode!r}, 'crash-test')\n"
                f"CASE_JOURNEY.step('completed before crash', 'journey.test', lambda: None, cases=({claim!r},))\n"))
            + ("def cleanup():\n    raise RuntimeError('injected cleanup failure')\n" if cleanup_failure else "")
            + "def main():\n"
            + "\n".join(f"    {line}" for line in body.splitlines())
            + "\n",
            encoding="utf-8",
        )
        summary = root / "journey-summary.md"
        bootstrap = root / "invoke_entrypoint.py"
        bootstrap.write_text(
            "import sys\n"
            + ("import resource, signal\nresource.setrlimit(resource.RLIMIT_FSIZE, (1, 1))\nsignal.signal(signal.SIGXFSZ, signal.SIG_IGN)\n"
               if limit_output else "")
            + "from entrypoint import run_runner\n"
            + ("from journey_selection import read_journey_selection, use_journey_selection\n"
               "requested = read_journey_selection({'KB_JOURNEY_CASES': 'S-268.1,S-268.2', "
               "'KB_JOURNEY_SELECTED_STEPS': 'S-268.1,S-268.2', "
               "'KB_JOURNEY_SELECTED_OWNING_STEPS': '{\\\"publish package\\\":[\\\"S-268.1\\\",\\\"S-268.2\\\"]}'})\n"
               "with use_journey_selection(requested):\n"
               "    raise SystemExit(run_runner(sys.argv[1], sys.argv[2], 'secured', selection=requested))\n"
               if selected else "raise SystemExit(run_runner(sys.argv[1], sys.argv[2], 'local'))\n"),
            encoding="utf-8",
        )
        env = os.environ.copy()
        env["HOME"] = str(home)
        env["PYTHONPATH"] = str(JOURNEY_DIR)
        result = subprocess.run(
            [sys.executable, "-B", str(bootstrap), str(runner), str(summary)],
            cwd=JOURNEY_DIR,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )
        return temporary, root, result

    def _assert_failure_report(self, temporary, root: Path, result: subprocess.CompletedProcess[str], reason: str):
        with temporary:
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            rendered = result.stdout + result.stderr
            self.assertIn(reason, rendered)
            self.assertIn("Next: cat ", result.stdout)
            report_path = root / "service-local.json"
            report = json.loads(report_path.read_text(encoding="utf-8"))
            self.assertTrue(any(step["name"] == "completed before crash" for step in report["steps"]))
            self.assertTrue(any(step["name"] == "runner crash" for step in report["steps"]))
            diagnostics = (root / "journey-diagnostics.log").read_text(encoding="utf-8")
            self.assertIn(reason, diagnostics)
            scoreboard = json.loads((root / "case-scoreboard-local.json").read_text(encoding="utf-8"))
            incomplete = scoreboard["incompleteRun"]
            self.assertIn("S-010.8", incomplete["recordedClaims"])
            self.assertNotIn("S-010.8", incomplete["unreportedClaims"])
            self.assertIn("S-010.1", incomplete["unreportedClaims"])
            failure_id, = incomplete["failureNodeIds"]
            failure = scoreboard["blockingDiagnostics"]["nodes"][failure_id]
            self.assertIn(reason, failure["reason"])
            self.assertEqual(failure["source"], "service-local.json")

    def test_uncaught_exception_keeps_partial_steps_and_reason(self):
        temporary, root, result = self._run_runner("raise RuntimeError('injected exception')")
        self._assert_failure_report(temporary, root, result, "injected exception")

    def test_crash_merges_partial_steps_without_overwriting_existing_evidence(self):
        temporary, root, result = self._run_runner(
            "global CASE_JOURNEY\n"
            "CASE_JOURNEY = Journey('local', 'merge-crash-test')\n"
            "CASE_JOURNEY.step('completed before crash', 'journey.test', lambda: None, cases=('S-010.8',))\n"
            "from pathlib import Path\n"
            "from invocations import write_report_json\n"
            "write_report_json(Path(__file__).with_name('service-local.json'), {"
            "'status': 'PASS', 'steps': [{'name': 'persisted workflow step', 'status': 'PASS', "
            "'cases': ['S-006.3']}], 'case_run': {'claims': [{'claimId': 'S-006.3', "
            "'status': 'PASS'}]}})\n"
            "raise RuntimeError('late injected exception')",
            initialize_journey_in_main=True,
        )
        with temporary:
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            report = json.loads((root / "service-local.json").read_text(encoding="utf-8"))
            self.assertTrue(any(step["name"] == "persisted workflow step" for step in report["steps"]))
            self.assertTrue(any(step["name"] == "completed before crash" for step in report["steps"]))
            self.assertTrue(any(step["name"] == "runner crash" for step in report["steps"]))
            claims = {item["claimId"]: item for item in report["case_run"]["claims"]}
            self.assertEqual(claims["S-006.3"]["status"], "PASS")

    def test_crash_redacts_secrets_from_private_runner_environments(self):
        secret = "synthetic-private-runner-secret-8341"
        temporary, root, result = self._run_runner(
            "import os\n"
            "global CASE_JOURNEY, ACTIVE_MAIN_ENV\n"
            "CASE_JOURNEY = Journey('local', 'redaction-crash-test')\n"
            f"CASE_JOURNEY.step('failed with private env', 'journey.test', lambda: 'step included {secret}', cases=('S-010.8',))\n"
            "ACTIVE_MAIN_ENV = dict(os.environ)\n"
            f"ACTIVE_MAIN_ENV['KB_JOURNEY_ADMIN_PASSWORD'] = {secret!r}\n"
            f"raise RuntimeError('failure included {secret}')",
            initialize_journey_in_main=True,
            cleanup_failure=True,
        )
        with temporary:
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertNotIn(secret, result.stdout + result.stderr)
            for report_name in ("service-local.json", "journey-diagnostics.log",
                                "case-scoreboard-local.json"):
                rendered = (root / report_name).read_text(encoding="utf-8")
                self.assertNotIn(secret, rendered, report_name)
                self.assertIn("[REDACTED]", rendered, report_name)
            report = json.loads((root / "service-local.json").read_text(encoding="utf-8"))
            names = [step["name"] for step in report["steps"]]
            self.assertEqual(names.count("failed with private env"), 1)

    def test_crash_reads_journey_created_inside_main(self):
        temporary, root, result = self._run_runner(
            "global CASE_JOURNEY\n"
            "CASE_JOURNEY = Journey('local', 'reassigned-crash-test')\n"
            "CASE_JOURNEY.step('completed after main assignment', 'journey.test', lambda: None, cases=('S-006.3',))\n"
            "raise RuntimeError('crash after main assignment')",
            initialize_journey_in_main=True,
        )
        with temporary:
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            report = json.loads((root / "service-local.json").read_text(encoding="utf-8"))
            self.assertTrue(any(step["name"] == "completed after main assignment" for step in report["steps"]))
            self.assertTrue(any(step["name"] == "runner crash" for step in report["steps"]))

    def test_crash_before_journey_preserves_requested_claim_selection(self):
        temporary, root, result = self._run_runner(
            "raise RuntimeError('unused')", selected=True, crash_before_journey=True)
        with temporary:
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            report = json.loads((root / "service-secured.json").read_text(encoding="utf-8"))
            self.assertEqual(report["case_run"]["selection"], ["S-268.1", "S-268.2"])
            self.assertEqual(report["case_run"]["selectedClaims"], ["S-268.1", "S-268.2"])
            self.assertEqual(report["case_run"]["selectedOwningSteps"], {
                "publish package": ["S-268.1", "S-268.2"]})
            scoreboard = json.loads((root / "case-scoreboard-secured.json").read_text(encoding="utf-8"))
            self.assertEqual(scoreboard["selection"], ["S-268.1", "S-268.2"])
            target_case = next(case for case in scoreboard["cases"] if case["id"] == "S-268")
            self.assertEqual(target_case["status"], "Unclaimed")
            self.assertEqual(target_case["passingClaims"], [])
            incomplete = scoreboard["incompleteRun"]
            self.assertEqual(incomplete["recordedClaims"], {})
            self.assertEqual(incomplete["unreportedClaims"], ["S-268.1", "S-268.2"])
            failure_id, = incomplete["failureNodeIds"]
            self.assertIn("injected early exception",
                          scoreboard["blockingDiagnostics"]["nodes"][failure_id]["reason"])

    def test_selected_sigterm_keeps_recorded_claim_and_only_reports_missing_selection(self):
        temporary, root, result = self._run_runner(
            "import os, signal\nos.kill(os.getpid(), signal.SIGTERM)", selected=True)
        with temporary:
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            scoreboard = json.loads((root / "case-scoreboard-secured.json").read_text(encoding="utf-8"))
            incomplete = scoreboard["incompleteRun"]
            self.assertEqual(set(incomplete["recordedClaims"]), {"S-268.1"})
            self.assertEqual(incomplete["unreportedClaims"], ["S-268.2"])
            self.assertEqual(incomplete["diagnosticLog"], "journey-diagnostics.log")
            failure_id, = incomplete["failureNodeIds"]
            self.assertIn("SIGTERM", scoreboard["blockingDiagnostics"]["nodes"][failure_id]["reason"])

    def test_helper_system_exit_keeps_partial_steps_and_reason(self):
        temporary, root, result = self._run_runner("raise SystemExit(17)")
        self._assert_failure_report(temporary, root, result, "SystemExit")

    def test_sigterm_keeps_partial_steps_and_reason(self):
        temporary, root, result = self._run_runner("import os, signal\nos.kill(os.getpid(), signal.SIGTERM)")
        self._assert_failure_report(temporary, root, result, "SIGTERM")

    def test_cleanup_exception_is_reported_after_main_returns(self):
        temporary, root, result = self._run_runner("return 0", cleanup_failure=True)
        self._assert_failure_report(temporary, root, result, "injected cleanup failure")

    def test_report_write_failure_keeps_reason_on_stdout(self):
        temporary, _root, result = self._run_runner("raise RuntimeError('before write failure')", limit_output=True)
        with temporary:
            self.assertEqual(result.returncode, 1)
            rendered = result.stdout + result.stderr
            self.assertIn("before write failure", rendered)
            self.assertIn("could not write", rendered)


if __name__ == "__main__":
    unittest.main()
