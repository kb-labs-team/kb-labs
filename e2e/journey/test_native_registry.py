import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).parent))
import native_registry
from native_registry import _signal_owned_child, descendants, owned_loopback_port
from invocations import start_background_command


class NativeRegistryOwnershipTests(unittest.TestCase):
    def test_signal_handler_only_records_request(self):
        native_registry._PENDING_SIGNAL = None
        child = Mock()
        with patch.object(native_registry, "_PENDING_SIGNAL", None):
            native_registry._handle_registry_signal(signal.SIGTERM, None)
            child.poll.assert_not_called()
            child.wait.assert_not_called()
            child.signal_owned_group.assert_not_called()
            self.assertEqual(native_registry._PENDING_SIGNAL, signal.SIGTERM)

    def test_signal_immediately_after_spawn_is_caught_and_child_is_torn_down(self):
        start = native_registry.start_background_command

        def start_then_signal(command, **kwargs):
            self.assertIs(signal.getsignal(signal.SIGHUP), native_registry._handle_registry_signal)
            child = start(command, **kwargs)
            native_registry._handle_registry_signal(signal.SIGHUP, None)
            return child

        with tempfile.TemporaryDirectory(prefix="native-registry-immediate-signal-") as temporary:
            root = Path(temporary)
            config = root / "config.yaml"
            config.write_text("storage: ./storage\n", encoding="utf-8")
            with patch("native_registry.start_background_command", side_effect=start_then_signal):
                result = native_registry.serve(
                    config, root / "registry.log", root / "registry.pid", root / "registry.port",
                    [sys.executable, "-c", "import time; time.sleep(30)"],
                )
            self.assertEqual(result, 128 + signal.SIGHUP)
            self.assertFalse((root / "registry.pid").exists())

    def test_listener_discovery_accepts_only_the_owned_loopback_process(self):
        self.assertEqual(owned_loopback_port(
            "p123\nf3\nn127.0.0.1:45678\nTST=LISTEN\n", {123}), 45678)
        with self.assertRaisesRegex(ValueError, "outside the native registry owner"):
            owned_loopback_port("p999\nf3\nn127.0.0.1:45678\nTST=LISTEN\n", {123})
        with self.assertRaisesRegex(ValueError, "not bound to loopback"):
            owned_loopback_port("p123\nf3\nn*:45678\nTST=LISTEN\n", {123})

    def test_process_tree_expands_from_the_owned_package_manager_process(self):
        self.assertEqual(descendants(10, "10 1\n11 10\n12 11\n20 1\n"), {10, 11, 12})

    def test_process_group_session_check_uses_the_host_session_api(self):
        result = subprocess.CompletedProcess(["ps"], 0, "123 42\n", "")
        with patch.object(native_registry, "run_harness_command", return_value=result), \
             patch.object(native_registry.os, "getsid", return_value=42):
            self.assertEqual(native_registry._process_group_members(42), {123})
        with patch.object(native_registry, "run_harness_command", return_value=result), \
             patch.object(native_registry.os, "getsid", return_value=99):
            with self.assertRaisesRegex(RuntimeError, "outside its owned session"):
                native_registry._process_group_members(42)

    def test_owner_refuses_to_signal_a_child_outside_its_created_session(self):
        child = start_background_command([sys.executable, "-c", "import time; time.sleep(20)"])
        try:
            with self.assertRaisesRegex(RuntimeError, "does not own an isolated process session"):
                _signal_owned_child(child, signal.SIGTERM)
            self.assertIsNone(child.poll())
        finally:
            child.terminate()
            child.wait(timeout=3)

    def test_external_saved_pgid_kill_interface_is_not_available(self):
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(20)"], start_new_session=True)
        try:
            result = subprocess.run([sys.executable, str(Path(__file__).with_name("native_registry.py")),
                                     "--kill-group", str(child.pid)], capture_output=True, text=True,
                                    timeout=5, check=False)
            self.assertNotEqual(result.returncode, 0)
            self.assertIsNone(child.poll(), "unverified PID/PGID interface signalled the test process")
        finally:
            child.terminate()
            child.wait(timeout=3)

    @unittest.skipUnless(shutil.which("lsof"), "native process listener ownership requires lsof")
    def test_owner_terminates_its_registry_process_group_with_bounded_wait(self):
        helper = Path(__file__).with_name("native_registry.py")
        with tempfile.TemporaryDirectory(prefix="native-registry-owner-") as temporary:
            root = Path(temporary)
            fake_server = root / "server.py"
            fake_server.write_text(
                "from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer\n"
                "import signal, time\n"
                "def stop(*_): time.sleep(.4); raise SystemExit(0)\n"
                "signal.signal(signal.SIGTERM, stop)\n"
                "class H(BaseHTTPRequestHandler):\n"
                " def do_GET(self):\n"
                "  self.send_response(200); self.end_headers(); self.wfile.write(b'PONG')\n"
                " def log_message(self, *args): pass\n"
                "ThreadingHTTPServer(('127.0.0.1', 0), H).serve_forever()\n",
                encoding="utf-8",
            )
            config = root / "config.yaml"
            config.write_text("storage: ./storage\n", encoding="utf-8")
            pid_file = root / "registry.pid"
            port_file = root / "registry.port"
            owner = subprocess.Popen([
                sys.executable, str(helper), "--config", str(config), "--log", str(root / "registry.log"),
                "--pid-file", str(pid_file), "--port-file", str(port_file), "--", sys.executable,
                str(fake_server),
            ], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
            try:
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline and owner.poll() is None and not port_file.exists():
                    time.sleep(0.05)
                self.assertIsNone(owner.poll(), "native registry owner exited before readiness")
                self.assertTrue(port_file.is_file())
                child_pid = int(pid_file.read_text(encoding="ascii"))
                port = int(port_file.read_text(encoding="ascii"))
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/-/ping", timeout=2) as response:
                    self.assertEqual(response.status, 200)
                owner.send_signal(signal.SIGTERM)
                time.sleep(0.05)
                owner.send_signal(signal.SIGHUP)
                owner.wait(timeout=8)
                self.assertFalse(pid_file.exists())
                with self.assertRaises(ProcessLookupError):
                    os.kill(child_pid, 0)
            finally:
                if owner.poll() is None:
                    owner.kill()
                    owner.wait(timeout=3)
                if owner.stderr is not None:
                    owner.stderr.close()


if __name__ == "__main__":
    unittest.main()
