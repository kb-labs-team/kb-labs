import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).parent))
from native_lock import acquire


class NativeJourneyLockTests(unittest.TestCase):
    def test_workspace_lock_serializes_runs_and_releases_when_owner_exits(self):
        helper = Path(__file__).with_name("native_lock.py")
        with tempfile.TemporaryDirectory(prefix="native-lock-test-") as temporary:
            root = Path(temporary) / "workspace"
            root.mkdir()
            other_root = Path(temporary) / "second-checkout"
            other_root.mkdir()
            lock_dir = Path(temporary) / "locks"
            ready = Path(temporary) / "first.ready"
            first = subprocess.Popen([
                sys.executable, str(helper), "--root", str(root), "--lock-dir", str(lock_dir),
                "--ready-file", str(ready), "--parent-pid", str(os.getpid()),
            ], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
            try:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not ready.is_file() and first.poll() is None:
                    time.sleep(0.01)
                self.assertIsNone(first.poll(), "first native lock owner exited before acquiring lock")
                self.assertEqual(json.loads(ready.read_text())['parentPid'], os.getpid())
                second = subprocess.run([
                    sys.executable, str(helper), "--root", str(other_root), "--lock-dir", str(lock_dir),
                    "--ready-file", str(Path(temporary) / "second.ready"),
                    "--parent-pid", str(os.getpid()),
                ], capture_output=True, text=True, timeout=5, check=False)
                self.assertEqual(second.returncode, 2)
                self.assertIn("already owns", second.stderr)

                first.send_signal(signal.SIGTERM)
                self.assertEqual(first.wait(timeout=5), 0)
                if first.stderr is not None:
                    first.stderr.close()
                self.assertFalse(ready.exists())

                third = subprocess.Popen([
                    sys.executable, str(helper), "--root", str(root), "--lock-dir", str(lock_dir),
                    "--ready-file", str(Path(temporary) / "third.ready"),
                    "--parent-pid", str(os.getpid()),
                ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, text=True)
                third_ready = Path(temporary) / "third.ready"
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not third_ready.is_file() and third.poll() is None:
                    time.sleep(0.01)
                self.assertIsNone(third.poll(), "lock could not be reacquired after the prior owner exited")
                self.assertTrue(third_ready.is_file())
                third.terminate()
                third.wait(timeout=5)
            finally:
                if first.poll() is None:
                    first.kill()
                    first.wait(timeout=5)

    def test_lock_helper_refuses_missing_parent_pid(self):
        with tempfile.TemporaryDirectory(prefix="native-lock-unit-") as temporary:
            ready = Path(temporary) / "ready"
            self.assertEqual(acquire(Path(temporary), Path(temporary), ready, -1), 0)
            self.assertFalse(ready.exists())


if __name__ == "__main__":
    unittest.main()
