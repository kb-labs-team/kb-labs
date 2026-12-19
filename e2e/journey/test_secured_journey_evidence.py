import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("evidence", Path(__file__).resolve().parents[2] / "scripts/ci/secured-journey-evidence.py")
evidence = importlib.util.module_from_spec(spec)
spec.loader.exec_module(evidence)


class SecuredEvidenceTest(unittest.TestCase):
    def test_missing_and_failed_jobs_remain_visible(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "installer-journey-job.json").write_text(json.dumps(
                {"selector": "failed", "mode": "secured", "status": "failure"}))
            result = evidence.summarize([{"selector": x, "mode": "secured"}
                                         for x in ("failed", "missing")], root)
            self.assertEqual([r["status"] for r in result["runners"]], ["failure", "missing"])
            self.assertFalse(result["passed"])

    def test_installer_case_reports_count_as_secured_evidence(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "installer-journey-job.json").write_text(json.dumps(
                {"selector": "installer-case-s001", "mode": "secured", "status": "success"}))
            (root / "installer-case-s001.json").write_text(json.dumps(
                {"case_run": {"mode": "secured"}}))
            result = evidence.summarize(
                [{"selector": "installer-case-s001", "mode": "secured"}], root)
            self.assertEqual(result["runners"], [{"selector": "installer-case-s001", "status": "success"}])
            self.assertTrue(result["passed"])

    def test_sharded_secured_runner_requires_every_unique_shard(self):
        matrix = [
            {"selector": "agent-secured:commit", "mode": "secured", "shard": shard, "shard_total": 3}
            for shard in (1, 2, 3)
        ]

        def write_shard(root: Path, directory_name: str, shard: int, status: str = "success") -> None:
            shard_dir = root / directory_name
            shard_dir.mkdir(parents=True, exist_ok=True)
            (shard_dir / "installer-journey-job.json").write_text(json.dumps({
                "selector": "agent-secured:commit",
                "mode": "secured",
                "status": status,
                "shard": shard,
                "shardTotal": 3,
            }))
            (shard_dir / "installer-case-secured.json").write_text(json.dumps(
                {"case_run": {"mode": "secured"}}))

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for shard in (1, 2, 3):
                write_shard(root, f"shard-{shard}", shard)
            result = evidence.summarize(matrix, root)
            self.assertTrue(result["passed"])
            self.assertEqual(result["runners"], [
                {"selector": "agent-secured:commit", "shard": 1, "status": "success"},
                {"selector": "agent-secured:commit", "shard": 2, "status": "success"},
                {"selector": "agent-secured:commit", "shard": 3, "status": "success"},
            ])

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for shard in (1, 3):
                write_shard(root, f"shard-{shard}", shard)
            result = evidence.summarize(matrix, root)
            self.assertFalse(result["passed"])
            self.assertEqual([r["status"] for r in result["runners"]], ["success", "missing", "success"])

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            write_shard(root, "shard-1a", 1)
            write_shard(root, "shard-1b", 1)
            write_shard(root, "shard-2", 2)
            write_shard(root, "shard-3", 3)
            result = evidence.summarize(matrix, root)
            self.assertFalse(result["passed"])
            self.assertEqual([r["status"] for r in result["runners"]], ["duplicate", "success", "success"])
