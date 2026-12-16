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
