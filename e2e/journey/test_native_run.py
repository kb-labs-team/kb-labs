import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from mock_llm_server import Handler, JourneyThreadingHTTPServer
from native_plan_requires_studio import plan_requires_studio


ROOT = Path(__file__).parent


class NativeRunTests(unittest.TestCase):
    def test_mock_server_bind_does_not_use_reverse_dns(self):
        with patch("socket.getfqdn", side_effect=AssertionError("reverse DNS is not needed")):
            server = JourneyThreadingHTTPServer(("127.0.0.1", 0), Handler)
        try:
            self.assertEqual(server.server_name, "127.0.0.1")
            self.assertGreater(server.server_port, 0)
            self.assertEqual(server.server_port, server.server_address[1])
        finally:
            server.server_close()

    def test_studio_plan_detection_is_independent_of_ripgrep(self):
        with tempfile.TemporaryDirectory(prefix="native-plan-") as temporary:
            plan = Path(temporary) / "selection.json"
            plan.write_text(json.dumps({"stepSources": ["e2e/studio/journey_steps.py"]}), encoding="utf-8")
            self.assertTrue(plan_requires_studio(plan))
            plan.write_text(json.dumps({"stepSources": ["e2e/journey/local_steps.py"]}), encoding="utf-8")
            self.assertFalse(plan_requires_studio(plan))

        script = (ROOT / "native-run.sh").read_text(encoding="utf-8")
        self.assertIn("native_plan_requires_studio.py", script)
        self.assertNotIn("| rg ", script)

    def test_mock_llm_publishes_ephemeral_port_file(self):
        with tempfile.TemporaryDirectory(prefix="native-mock-llm-") as temporary:
            port_file = Path(temporary) / "mock.port"
            process = subprocess.Popen(
                [sys.executable, str(ROOT / "mock_llm_server.py"), "--host", "127.0.0.1",
                 "--port", "0", "--port-file", str(port_file)],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            try:
                for _ in range(100):
                    if port_file.is_file() and port_file.stat().st_size:
                        break
                    if process.poll() is not None:
                        stdout, stderr = process.communicate(timeout=2)
                        self.fail(f"mock server exited before readiness: {stdout}\n{stderr}")
                    time.sleep(0.05)
                self.assertTrue(port_file.is_file() and port_file.stat().st_size)
                port = int(port_file.read_text(encoding="ascii"))
                self.assertGreater(port, 0)
                self.assertLessEqual(port, 65535)
            finally:
                process.terminate()
                _stdout, stderr = process.communicate(timeout=5)
                if port_file.exists():
                    self.assertIn("Published deterministic mock LLM port", stderr)


if __name__ == "__main__":
    unittest.main()
