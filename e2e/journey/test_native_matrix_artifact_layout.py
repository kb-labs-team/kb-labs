import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import validate_release_candidate_matrix as matrix


class NativeArtifactLayoutTest(unittest.TestCase):
    def test_load_reports_accepts_linux_and_promoted_artifact_roots(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            linux = root / "linux"
            macos = root / "native-artifact"
            linux.mkdir()
            macos.mkdir()
            (linux / "service-linux.json").write_text('{"platform":"linux"}')
            (macos / "installer-case-native-macos.json").write_text('{"platform":"darwin"}')
            reports, problems = matrix.load_reports(root)
            self.assertEqual(problems, [])
            self.assertEqual({row["platform"] for row in reports}, {"linux", "darwin"})

    def test_promoted_reports_are_relative_to_downloaded_artifact_root(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            artifact = root / "service-journey-results-local-macos-native"
            manifest_dir = artifact / "native/macos/commit/index/run"
            manifest_dir.mkdir(parents=True)
            report = artifact / "service-example-native-macos-run.json"
            report.write_text(json.dumps({"nativeExecution": {
                "runId": "run", "runnerSelector": "example", "exitCode": 0}}))
            candidate = {key: key for key in ("sourceCommit", "sourceTree", "releaseIndexSha256",
                                               "releaseDigest", "inventorySha256")}
            manifest = {**candidate, "schema": "kb.journey-native-execution/v1", "status": "PASS",
                        "runId": "run", "runners": [{"runnerSelector": "example", "exitCode": 0,
                        "reports": [{"path": report.name, "sha256": hashlib.sha256(report.read_bytes()).hexdigest()}]}]}
            (manifest_dir / "native-execution.json").write_text(json.dumps(manifest))
            with patch.dict(matrix.RUNNERS, {"example": type("Runner", (), {"mode": "local"})()}):
                self.assertEqual(matrix.native_execution_problems(root, candidate), [])
            report.write_text("{}")
            self.assertTrue(matrix.native_execution_problems(root, candidate))
