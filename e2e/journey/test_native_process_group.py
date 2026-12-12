import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
import native_process_group
from native_process_group import group_members, run


class NativeOwnedProcessGroupTests(unittest.TestCase):
    def test_signal_handler_only_records_request_without_polling_or_signaling(self):
        native_process_group._PENDING_SIGNAL = None
        native_process_group._handle_signal(signal.SIGTERM, None)
        self.assertEqual(native_process_group._PENDING_SIGNAL, signal.SIGTERM)

    def test_signal_immediately_after_spawn_is_caught_and_child_is_torn_down(self):
        start = native_process_group.start_background_command

        def start_then_signal(command, **kwargs):
            self.assertIs(signal.getsignal(signal.SIGTERM), native_process_group._handle_signal)
            process = start(command, **kwargs)
            native_process_group._handle_signal(signal.SIGTERM, None)
            return process

        with patch.object(native_process_group, "start_background_command", side_effect=start_then_signal):
            result = run([sys.executable, "-c", "import time; time.sleep(30)"])
        self.assertEqual(result, 128 + signal.SIGTERM)

    def test_command_exit_is_propagated_after_process_group_is_empty(self):
        self.assertEqual(run([sys.executable, "-c", "raise SystemExit(7)"]), 7)

    def test_signal_teardown_stops_the_verified_owned_session(self):
        helper = Path(__file__).with_name("native_process_group.py")
        with tempfile.TemporaryDirectory(prefix="native-process-group-") as temporary:
            ready = Path(temporary) / "ready"
            child_code = (
                "import os,subprocess,time,pathlib,sys,signal; p=subprocess.Popen(['sleep','30']); "
                "signal.signal(signal.SIGTERM, lambda *_: (time.sleep(.4), sys.exit(0))); "
                "pathlib.Path(sys.argv[1]).write_text(f'{os.getpid()} {p.pid}'); time.sleep(30)"
            )
            wrapper = subprocess.Popen([
                sys.executable, str(helper), "--", sys.executable, "-c",
                "import sys; " + child_code, str(ready),
            ], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
            try:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not ready.exists() and wrapper.poll() is None:
                    time.sleep(0.02)
                self.assertTrue(ready.is_file(), "owned command did not start its child")
                group_id, child_pid = map(int, ready.read_text().split())
                wrapper.send_signal(signal.SIGTERM)
                time.sleep(0.05)
                wrapper.send_signal(signal.SIGTERM)
                self.assertEqual(wrapper.wait(timeout=15), 143)
                deadline = time.monotonic() + 2
                while time.monotonic() < deadline:
                    members = group_members(group_id)
                    if members == set():
                        break
                    time.sleep(0.05)
                self.assertEqual(members, set(), f"owned child group remains: {members}")
            finally:
                if wrapper.poll() is None:
                    wrapper.kill()
                    wrapper.wait(timeout=5)
                if wrapper.stderr is not None:
                    wrapper.stderr.close()

    def test_unverified_process_group_preserves_native_state(self):
        with tempfile.TemporaryDirectory(prefix="native-process-group-state-") as temporary:
            native_root = Path(temporary) / "native"
            native_root.mkdir()
            with patch.dict(os.environ, {"KB_JOURNEY_NATIVE_ROOT": str(native_root)}), \
                 patch.object(native_process_group, "group_members", return_value={999}):
                with self.assertRaisesRegex(RuntimeError, "left process-group members"):
                    run([sys.executable, "-c", "pass"])
            marker = native_root / ".native-runner-processes-remain"
            self.assertTrue(marker.is_file())
            self.assertIn("process-group members", marker.read_text())

    def test_drain_timeout_after_leader_exit_preserves_native_root(self):
        helper = Path(__file__).with_name("native_process_group.py")
        with tempfile.TemporaryDirectory(prefix="native-process-group-drain-") as temporary:
            root = Path(temporary)
            native_root = root / "native"
            native_root.mkdir()
            ready = root / "ready"
            descendant_code = (
                "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(30)"
            )
            leader_code = (
                "import pathlib,signal,subprocess,sys,time; "
                "child=subprocess.Popen([sys.executable,'-c',sys.argv[2]]); "
                "pathlib.Path(sys.argv[1]).write_text(str(child.pid)); "
                "signal.signal(signal.SIGTERM, lambda *_: sys.exit(0)); time.sleep(30)"
            )
            env = dict(os.environ, KB_JOURNEY_NATIVE_ROOT=str(native_root))
            wrapper = subprocess.Popen([
                sys.executable, str(helper), "--", sys.executable, "-c", leader_code,
                str(ready), descendant_code,
            ], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, env=env)
            descendant_pid = None
            try:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not ready.exists() and wrapper.poll() is None:
                    time.sleep(0.02)
                self.assertTrue(ready.is_file(), "owned command did not start its descendant")
                descendant_pid = int(ready.read_text())
                wrapper.send_signal(signal.SIGTERM)
                self.assertEqual(wrapper.wait(timeout=15), 2)
                marker = native_root / ".native-runner-processes-remain"
                self.assertTrue(marker.is_file(), "drain failure must preserve the native root")
                self.assertIn("did not drain", marker.read_text())
            finally:
                if descendant_pid is not None:
                    try:
                        os.kill(descendant_pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                if wrapper.poll() is None:
                    wrapper.kill()
                    wrapper.wait(timeout=5)
                if wrapper.stderr is not None:
                    wrapper.stderr.close()


if __name__ == "__main__":
    unittest.main()
