from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from runner import run_temporary_platform_plugin_phase, studio_fixture_phase_outcome


class TemporaryPlatformPluginPhaseTests(unittest.TestCase):
    def test_missing_phase_verdict_is_blocked_and_failures_are_preserved(self):
        self.assertTrue(studio_fixture_phase_outcome(False, None).startswith("BLOCKED:"))
        self.assertEqual(studio_fixture_phase_outcome(False, "install failed"), "install failed")
        self.assertEqual(studio_fixture_phase_outcome(True, "MF assertion failed"), "MF assertion failed")
        self.assertEqual(studio_fixture_phase_outcome(True, "platform host restart after fixture cleanup failed"),
                         "platform host restart after fixture cleanup failed")
        self.assertIsNone(studio_fixture_phase_outcome(True, None))

    def test_install_exception_still_uninstalls_verifies_and_restarts(self):
        events = []
        listed = [[], []]

        def list_plugins():
            events.append("list")
            return listed.pop(0)

        def install():
            events.append("install")
            raise RuntimeError("partial install")

        def uninstall():
            events.append("uninstall")

        def restart(phase):
            events.append(f"restart:{phase}")

        message = run_temporary_platform_plugin_phase(
            "@kb-labs/commit", list_plugins=list_plugins, install_plugin=install,
            uninstall_plugin=uninstall, restart_host=restart,
            exercise_phase=lambda: self.fail("phase must not run after install error"))

        self.assertIn("partial install", message)
        self.assertEqual(events, ["list", "install", "uninstall", "list", "restart:fixture cleanup"])

    def test_preexisting_plugin_is_preserved_without_mutations(self):
        events = []
        initial_plugins = ["@kb-labs/commit", "@kb-labs/steward"]

        def list_plugins():
            events.append("list")
            return list(initial_plugins)

        def exercise():
            events.append("exercise")
            return None

        message = run_temporary_platform_plugin_phase(
            "@kb-labs/commit", list_plugins=list_plugins,
            install_plugin=lambda: events.append("install"),
            uninstall_plugin=lambda: events.append("uninstall"),
            restart_host=lambda phase: events.append(f"restart:{phase}"),
            exercise_phase=exercise)

        self.assertIsNone(message)
        self.assertEqual(events, ["list", "exercise", "list"])

    def test_preexisting_plugin_phase_reports_scope_changes_without_cleanup(self):
        events = []
        listed = [["@kb-labs/commit"], ["@kb-labs/commit", "@kb-labs/other"]]

        def list_plugins():
            events.append("list")
            return listed.pop(0)

        message = run_temporary_platform_plugin_phase(
            "@kb-labs/commit", list_plugins=list_plugins,
            install_plugin=lambda: events.append("install"),
            uninstall_plugin=lambda: events.append("uninstall"),
            restart_host=lambda phase: events.append(f"restart:{phase}"),
            exercise_phase=lambda: events.append("exercise"))

        self.assertIn("platform plugin scope changed", message)
        self.assertEqual(events, ["list", "exercise", "list"])

    def test_cleanup_verification_failure_is_reported_after_restart(self):
        events = []

        def list_plugins():
            events.append("list")
            return [] if events.count("list") == 1 else ["@kb-labs/commit"]

        message = run_temporary_platform_plugin_phase(
            "@kb-labs/commit", list_plugins=list_plugins,
            install_plugin=lambda: events.append("install"),
            uninstall_plugin=lambda: events.append("uninstall"),
            restart_host=lambda phase: events.append(f"restart:{phase}"),
            exercise_phase=lambda: None)

        self.assertIn("remains in platform scope", message)
        self.assertEqual(events[-1], "restart:fixture cleanup")


if __name__ == "__main__":
    unittest.main()
