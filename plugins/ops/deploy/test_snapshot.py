"""Offline publication and input boundary checks for the systemd collector."""
import json
import os
import tempfile
import unittest
from pathlib import Path
import snapshot


class Publication(unittest.TestCase):
    def test_only_metrics_and_no_log_text(self):
        data = {"containers": [{"healthLogs": [{"exitCode": 1, "output": "private"}]}],
                "backup": {"journalTail": ["private"]}}
        snapshot.sanitize(data)
        self.assertNotIn("private", json.dumps(data))
        self.assertEqual(data["containers"][0]["healthLogs"][0]["exitCode"], 1)

    def test_failed_write_preserves_previous_snapshot(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / 'snapshot.json'
            snapshot.publish(path, {"ok": 1}, os.getgid())
            self.assertEqual(path.stat().st_mode & 0o777, 0o640)
            with self.assertRaises(ValueError):
                snapshot.publish(path, {"invalid": float('nan')}, os.getgid())
            self.assertEqual(json.loads(path.read_text()), {"ok": 1})

    def test_restic_env_not_executed(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "restic.env"
            path.write_text("export AWS_ACCESS_KEY_ID=test\nPATH=/untrusted\nRESTIC_REPOSITORY='$(false)'\n")
            env = snapshot.restic_env(path)
            self.assertEqual(env["RESTIC_REPOSITORY"], "$(false)")
            self.assertNotIn("PATH", env)
