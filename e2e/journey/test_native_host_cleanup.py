import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).parent))
from native_host_cleanup import stop_all_owned_platforms, stop_owned_platform
from installed_fixture import layout_value


def result(data, *, code=0):
    return subprocess.CompletedProcess(args=[], returncode=code,
                                       stdout=json.dumps({"ok": code == 0, "data": data}), stderr="")


class NativeOwnedHostCleanupTests(unittest.TestCase):
    def test_scoped_cli_stops_and_verifies_only_a_platform_under_native_root(self):
        with tempfile.TemporaryDirectory(prefix="native-host-cleanup-") as temporary:
            native_root = Path(temporary)
            home = native_root / "tmp" / "kb-journey-home-1"
            platform_root = home / "kb-platform"
            launcher = home / ".local" / "bin" / "kb-create"
            version = platform_root / "versions" / "1"
            receipt = version / ".kb" / "v2" / "receipt.json"
            current = platform_root / layout_value("currentLink")
            current.parent.mkdir(parents=True, exist_ok=True)
            current.symlink_to(version.relative_to(platform_root), target_is_directory=True)
            receipt.parent.mkdir(parents=True)
            receipt.write_text("{}")
            pid_record = platform_root / layout_value("hostStateDirectory") / "host.pid"
            launcher.parent.mkdir(parents=True)
            launcher.write_text("owned test launcher")
            pid_record.parent.mkdir(parents=True)
            pid_record.write_text("1234\n")
            calls = []

            def invoke(args, **kwargs):
                calls.append(args)
                if args[1] == "stop":
                    pid_record.unlink()
                    return result({"stopped": {"wasRunning": True}})
                return result({"installed": True, "running": False,
                               "host": {"state": "stopped", "pid": 0}})

            self.assertEqual(stop_all_owned_platforms(native_root, runner=invoke), [])
            self.assertEqual([call[1] for call in calls], ["stop", "status"])
            self.assertTrue(all(call[call.index("--platform-root") + 1] == str(platform_root.resolve())
                                for call in calls))

    def test_teardown_discovers_nested_component_installation_roots(self):
        with tempfile.TemporaryDirectory(prefix="native-host-cleanup-") as temporary:
            native_root = Path(temporary)
            nested_home = native_root / "tmp" / "kb-journey-home-1" / "s348-agent-3"
            platform_root = nested_home / "platform"
            outer_home = nested_home.parent
            launcher = outer_home / ".local" / "bin" / "kb-create"
            version = platform_root / "versions" / "selected"
            receipt = version / ".kb" / "v2" / "receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text("{}")
            launcher.parent.mkdir(parents=True)
            launcher.write_text("owned test launcher")
            current = platform_root / layout_value("currentLink")
            current.parent.mkdir(parents=True, exist_ok=True)
            current.symlink_to(version.relative_to(platform_root), target_is_directory=True)
            calls = []

            def invoke(args, **_kwargs):
                calls.append(args)
                if args[1] == "stop":
                    return result({"stopped": {"wasRunning": True}})
                return result({"installed": True, "running": False,
                               "host": {"state": "stopped", "pid": 0}})

            self.assertEqual(stop_all_owned_platforms(native_root, runner=invoke), [])
            self.assertEqual([call[1] for call in calls], ["stop", "status"])
            self.assertEqual(calls[0][calls[0].index("--platform-root") + 1], str(platform_root.resolve()))

    def test_teardown_discovers_interrupted_install_from_owned_pid_record_without_current_link(self):
        with tempfile.TemporaryDirectory(prefix="native-host-cleanup-") as temporary:
            native_root = Path(temporary)
            platform_root = native_root / "tmp" / "nested" / "platform"
            launcher = platform_root.parent / ".local" / "bin" / "kb-create"
            pid_record = platform_root / layout_value("hostStateDirectory") / "host.pid"
            launcher.parent.mkdir(parents=True)
            launcher.write_text("owned test launcher")
            pid_record.parent.mkdir(parents=True)
            pid_record.write_text("1234\n")
            calls = []

            def invoke(args, **_kwargs):
                calls.append(args)
                if args[1] == "stop":
                    pid_record.unlink()
                    return result({"stopped": {"wasRunning": True}})
                return result({"installed": True, "running": False,
                               "host": {"state": "stopped", "pid": 0}})

            self.assertEqual(stop_all_owned_platforms(native_root, runner=invoke), [])
            self.assertEqual([call[1] for call in calls], ["stop", "status"])

    def test_teardown_refuses_roots_outside_native_temp_and_does_not_invoke_cli(self):
        with tempfile.TemporaryDirectory(prefix="native-host-cleanup-") as temporary:
            native_root = Path(temporary) / "run"
            native_root.mkdir()
            foreign_root = Path(temporary) / "foreign-platform"
            foreign_root.mkdir()
            launcher = native_root / "kb-create"
            launcher.write_text("not invoked")
            calls = []
            failure = stop_owned_platform(foreign_root, launcher, native_root,
                                          runner=lambda *args, **kwargs: calls.append(args))
            self.assertIn("outside native run state", failure)
            self.assertEqual(calls, [])

    def test_teardown_preserves_platform_when_cli_does_not_confirm_stopped_state(self):
        with tempfile.TemporaryDirectory(prefix="native-host-cleanup-") as temporary:
            native_root = Path(temporary)
            platform_root = native_root / "platform"
            platform_root.mkdir()
            launcher = native_root / "kb-create"
            launcher.write_text("owned test launcher")
            calls = iter((result({"stopped": {"wasRunning": True}}),
                          result({"installed": True, "running": True,
                                  "host": {"state": "running", "pid": 1234}})))
            failure = stop_owned_platform(platform_root, launcher, native_root,
                                          runner=lambda *args, **kwargs: next(calls))
            self.assertIn("did not confirm", failure)
            self.assertTrue(platform_root.exists())


if __name__ == "__main__":
    unittest.main()
