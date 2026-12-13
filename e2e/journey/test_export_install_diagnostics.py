from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).parent))

from export_install_diagnostics import MAX_ARTIFACT_BYTES, export_install_diagnostics


class InstallFailureDiagnosticExportTests(unittest.TestCase):
    def test_uses_early_output_snapshot_when_invocation_enrichment_does_not_finish(self):
        with tempfile.TemporaryDirectory(prefix="journey-native-early-output-") as temporary:
            reports = Path(temporary) / "reports" / "native" / "macos" / "run-1" / "service-local"
            snapshot = reports / "qa-attempts" / "install-1" / "invocations" / "failed-command-output.jsonl"
            snapshot.parent.mkdir(parents=True)
            snapshot.write_text(json.dumps({
                "step_id": "PC-001.2",
                "kind": "command",
                "argv": ["kb-create", "install", "--json"],
                "exit_code": 1,
                "stdout": "installer stdout",
                "stderr": "installer stderr",
                "capturePhase": "before-validation",
            }) + "\n", encoding="utf-8")
            output = Path(temporary) / "reports" / "native" / "macos" / "install-failure-diagnostics.json"

            payload = export_install_diagnostics(output.parents[0], output)

        invocation = payload["attempts"][0]["invocations"][0]
        self.assertIn("installer stdout", invocation["stdout"])
        self.assertIn("installer stderr", invocation["stderr"])

    def test_exports_install_stdout_stderr_and_diagnostics_with_shared_redaction(self):
        nested_secret = "nested-password-sentinel-12345"
        query_token = "query-token-sentinel-12345"
        diagnostic_secret = "typed-error-log-secret-12345"
        with tempfile.TemporaryDirectory(prefix="journey-install-diagnostics-") as temporary:
            reports = Path(temporary) / "reports"
            attempt = reports / "qa-attempts" / "install-1"
            calls = attempt / "invocations" / "calls.jsonl"
            calls.parent.mkdir(parents=True)
            evidence = attempt / "invocations" / "evidence" / "0001-01-install.log"
            evidence.parent.mkdir(parents=True)
            evidence.write_text(f"registry failure; token={diagnostic_secret}\n", encoding="utf-8")
            arbitrary = attempt / "future-untrusted-diagnostic.log"
            arbitrary.write_text(f"token={diagnostic_secret}\n", encoding="utf-8")
            url = f"https://user:credential@example.test/install?token={query_token}"
            calls.write_text(json.dumps({
                "step_id": "PC-001.2",
                "kind": "command",
                "argv": ["kb-create", "install", "--json"],
                "exit_code": 1,
                "duration_seconds": 38.2,
                "stdout": json.dumps({"error": {"password": nested_secret, "message": "failed"}}),
                "stderr": f"install failed at {url}",
                "error_envelope": {"error": {"details": {
                    "cause": {"message": f"nested request {url}", "password": nested_secret},
                }}},
                "invocation_evidence": ["invocations/evidence/0001-01-install.log"],
                "error": None,
            }) + "\n", encoding="utf-8")
            output = reports / "install-failure-diagnostics" / "diagnostics.json"

            payload = export_install_diagnostics(reports, output)
            rendered = output.read_text(encoding="utf-8")

        self.assertEqual(payload["schema"], "kb.journey.install-failure-diagnostics/v1")
        self.assertEqual(payload["attempts"][0]["invocations"][0]["exit_code"], 1)
        self.assertIn("registry failure", payload["attempts"][0]["diagnostics"][0]["contents"])
        self.assertNotIn(nested_secret, rendered)
        self.assertNotIn(query_token, rendered)
        self.assertNotIn("user:credential", rendered)
        self.assertNotIn(diagnostic_secret, rendered)
        self.assertNotIn("future-untrusted-diagnostic.log", rendered)

    def test_caps_total_export_size_and_marks_truncated_command_output(self):
        with tempfile.TemporaryDirectory(prefix="journey-install-diagnostics-size-") as temporary:
            reports = Path(temporary) / "reports"
            calls = reports / "qa-attempts" / "large-install" / "invocations" / "calls.jsonl"
            calls.parent.mkdir(parents=True)
            evidence_dir = calls.parent / "evidence"
            evidence_dir.mkdir()
            rows = []
            for index in range(12):
                evidence_path = f"invocations/evidence/{index:04d}-01-install.log"
                (evidence_dir / f"{index:04d}-01-install.log").write_text(
                    "z" * (64 * 1024), encoding="utf-8")
                rows.append({
                "step_id": "PC-001.2",
                "kind": "command",
                "argv": ["kb-create", "install", "--json"],
                "exit_code": 1,
                "stdout": "x" * (64 * 1024),
                "stderr": "y" * (64 * 1024),
                "invocation_evidence": [evidence_path],
                })
            calls.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
            output = reports / "install-failure-diagnostics" / "diagnostics.json"

            export_install_diagnostics(reports, output)
            rendered = output.read_text(encoding="utf-8")
            output_size = output.stat().st_size

        self.assertLessEqual(output_size, MAX_ARTIFACT_BYTES)
        self.assertIn("[truncated by Journey diagnostic export]", rendered)


if __name__ == "__main__":
    unittest.main()
