import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from installed_fixture import saved_release_index, stop_fixture_host, layout_value


class SavedReleaseIndexPathTests(unittest.TestCase):
    def test_release_index_path_uses_the_installer_xdg_data_root(self):
        self.assertEqual(saved_release_index("/isolated/home", {"XDG_DATA_HOME": "/isolated/xdg/data"}),
                         Path("/isolated/xdg/data/kb-create/release-index.json"))

    def test_release_index_path_uses_home_data_default_when_xdg_is_unset(self):
        self.assertEqual(saved_release_index("/isolated/home", {}),
                         Path("/isolated/home/.local/share/kb-create/release-index.json"))

    def test_native_source_aligned_index_override_requires_native_run_and_existing_file(self):
        with tempfile.TemporaryDirectory(prefix="native-index-override-") as temporary:
            derived = Path(temporary) / "derived.json"
            derived.write_text("{}")
            env = {"KB_JOURNEY_NATIVE_ROOT": temporary,
                   "KB_JOURNEY_NATIVE_DERIVED_INDEX": str(derived)}
            self.assertEqual(saved_release_index("/unused", env), derived)
            with self.assertRaisesRegex(ValueError, "only valid for a native Journey"):
                saved_release_index("/unused", {"KB_JOURNEY_NATIVE_DERIVED_INDEX": str(derived)})
            with self.assertRaisesRegex(ValueError, "is missing"):
                saved_release_index("/unused", {"KB_JOURNEY_NATIVE_ROOT": temporary,
                                                  "KB_JOURNEY_NATIVE_DERIVED_INDEX": str(derived) + ".missing"})


class FixtureHostTeardownTests(unittest.TestCase):
    def test_fixture_teardown_requires_a_stopped_status_and_removed_pid_record(self):
        with tempfile.TemporaryDirectory(prefix="fixture-stop-verify-") as temporary:
            root = Path(temporary) / "platform"
            version = root / "versions" / "1"
            current = root / layout_value("currentLink")
            current.parent.mkdir(parents=True)
            current.symlink_to(version.relative_to(root), target_is_directory=True)
            receipt = version / ".kb" / "v2" / "receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text("{}")
            pid_record = root / layout_value("hostStateDirectory") / "host.pid"
            pid_record.parent.mkdir(parents=True)
            pid_record.write_text("1234\n")
            calls = []

            def invoke(args):
                operation = args[1]
                calls.append(operation)
                if operation == "stop":
                    pid_record.unlink()
                    payload = {"stopped": {"wasRunning": True}}
                elif len([item for item in calls if item == "status"]) == 1:
                    payload = {"running": True, "host": {"state": "running"}}
                else:
                    payload = {"running": False, "host": {"state": "stopped"}}
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": payload}), "")

            stop_fixture_host(root, "/owned/kb-create", invoke)
            self.assertEqual(calls, ["status", "stop", "status"])
            self.assertFalse(pid_record.exists())

    def test_fixture_teardown_rejects_successful_stop_without_stopped_confirmation(self):
        with tempfile.TemporaryDirectory(prefix="fixture-stop-verify-") as temporary:
            root = Path(temporary) / "platform"
            version = root / "versions" / "1"
            current = root / layout_value("currentLink")
            current.parent.mkdir(parents=True)
            current.symlink_to(version.relative_to(root), target_is_directory=True)
            receipt = version / ".kb" / "v2" / "receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text("{}")
            values = iter(({"running": True, "host": {"state": "running"}},
                           {"stopped": {"wasRunning": True}},
                           {"running": True, "host": {"state": "running"}}))

            def invoke(args):
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": next(values)}), "")

            with self.assertRaisesRegex(RuntimeError, "did not confirm stopped fixture"):
                stop_fixture_host(root, "/owned/kb-create", invoke)


if __name__ == "__main__":
    unittest.main()
