from __future__ import annotations

import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from studio_marketplace_steps import COMMIT, run_studio_marketplace_journey


class MarketplaceJourneyHarnessTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name).resolve()
        self.project = self.home / "Main Project"
        self.project.mkdir()
        self.projects = {}
        self.events = []
        self.install_count = 0

    def write_lock(self, project):
        kb = project / ".kb"
        kb.mkdir()
        (kb / "marketplace.lock").write_text(json.dumps({
            "schema": "kb.marketplace/3", "plugins": {COMMIT: {
                "package": COMMIT, "version": "2.0.1", "source": "marketplace",
                "marketplaceSource": "registry", "signatureStatus": "verified", "enabled": True,
                "integrity": "sha512-test",
            }},
        }))

    def cli(self, command, *, cwd, env, timeout):
        args = command[1:]
        data = {}
        gateway = env["KB_GATEWAY_URL"]
        if command[0] == "git":
            self.assertTrue(cwd.is_dir())
            return subprocess.CompletedProcess(command, 0, "", "")
        if args[:2] == ["project", "add"]:
            self.assertEqual(args[2], str(cwd))
            self.assertEqual(args[3:], ["--name", cwd.name, "--json"])
            self.assertRegex(args[4], r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
            project_id = f"prj_test_{len(self.projects)}"
            self.projects[project_id] = cwd
            data = {"project": {"id": project_id, "path": str(cwd), "name": cwd.name}}
        elif args[:2] == ["project", "remove"]:
            self.assertEqual(cwd, self.project)
            path = self.projects.pop(args[2])
            self.assertTrue(path.is_dir())
        elif args[:3] == ["marketplace", "plugins", "search"]:
            if args[3] == "--json":
                return subprocess.CompletedProcess(command, 2, json.dumps({
                    "ok": False, "error": {"code": "KB_RUNTIME_INPUT_INVALID", "message": "Specify a search query",
                                           "hint": "Usage: kb marketplace plugins search <query>"},
                }), "")
            row = {"id": COMMIT, "version": "2.0.1", "primaryKind": "plugin", "provides": ["cli"]}
            entries = [row] if args[3] == "commit" else []
            data = {"entries": entries, "total": len(entries)}
            self.events.append(f"search {args[3]} {gateway}")
        elif args[:3] == ["marketplace", "plugins", "list"]:
            self.assertEqual(args[3:], ["--scope", "project", "--json"])
            row = {"id": COMMIT, "version": "2.0.1", "primaryKind": "plugin", "provides": ["cli"],
                   "source": "marketplace", "scope": "project", "enabled": True, "signatureStatus": "verified"}
            data = {"entries": [row], "total": 1}
            self.events.append(f"list {cwd.name} {gateway}")
        elif args[:2] == ["marketplace", "install"]:
            self.assertEqual(cwd.name, "marketplace-project-b")
            self.assertEqual(gateway, "http://localhost:4400")
            self.assertEqual(args[2:], [f"{COMMIT}@2.0.1", "--json"])
            self.install_count += 1
            data = {"scope": "project", "installed": [{
                "id": COMMIT, "version": "2.0.1", "source": "registry", "signatureStatus": "verified",
            }]}
            self.write_lock(cwd)
        else:
            self.fail(f"unexpected command: {command}")
        return subprocess.CompletedProcess(command, 0, json.dumps({"ok": True, "data": data}), "")

    def publish(self, project, env, runner):
        self.assertIn(project, self.projects.values())
        self.assertEqual(len(self.projects), 2)
        self.events.append("publish")
        return "2.0.1", {"integrity": "sha512-test"}

    def browser(self, command, env, report, mode, shell_passed, cases, **options):
        self.assertIn("marketplace.spec.js", command)
        self.assertEqual(env["KB_STUDIO_MARKETPLACE_COMMIT_VERSION"], "2.0.1")
        self.assertEqual(self.projects[env["KB_STUDIO_PROJECT_ID"]].name, env["KB_STUDIO_PROJECT_NAME"])
        self.assertEqual(self.projects[env["KB_STUDIO_PROJECT_B_ID"]].name, env["KB_STUDIO_PROJECT_B_NAME"])
        self.events.append("browser " + env["GATEWAY_URL"])
        if env["GATEWAY_URL"] == "http://localhost:4000":
            self.write_lock(self.projects[env["KB_STUDIO_PROJECT_ID"]])
        Path(env["KB_STUDIO_PLAYWRIGHT_JSON"]).write_text(json.dumps({"suites": [{"specs": [{
            "title": f"report @{case}", "tests": [{"results": [{"status": "passed"}]}],
        } for case in cases]}]}))
        return True, 0.1, "passed"

    def restart(self):
        self.events.append("restart")
        return "http://localhost:4400"

    def run_journey(self, browser, restart):
        with patch("studio_marketplace_steps.publish_registry_commit_fixture", side_effect=self.publish), \
             patch("studio_marketplace_steps._installed_gateway_url", return_value="http://localhost:4000"), \
             patch("studio_marketplace_steps.run_studio_browser_step", side_effect=browser):
            try:
                return run_studio_marketplace_journey(
                    mode="local", env={"HOME": str(self.home)}, main_project=self.project, kb_bin="/test/kb",
                    report=self.home / "report.json", restart=restart, runner=self.cli,
                )
            finally:
                self.assertEqual(self.projects, {})
                self.assertEqual(list(self.home.glob("studio-marketplace-*")), [])

    def test_publishes_and_verifies_cli_and_browser_across_restart(self):
        self.assertIsNone(self.run_journey(self.browser, self.restart))
        self.assertEqual(self.install_count, 1)
        self.assertEqual(self.events, [
            "publish", "browser http://localhost:4000", "search no-journey-plugin-by-this-name http://localhost:4000",
            "search commit http://localhost:4000", "list marketplace-project-a http://localhost:4000",
            "restart", "search commit http://localhost:4400", "list marketplace-project-a http://localhost:4400",
            "browser http://localhost:4400", "list marketplace-project-b http://localhost:4400",
        ])

    def test_cleans_both_projects_and_preserves_a_browser_error(self):
        self.assertEqual(self.run_journey(lambda *_args, **_kw: (False, 0.1, "browser failure"), self.restart),
                         "browser failure")
        self.assertEqual(self.install_count, 0)
        self.assertEqual(self.events, ["publish"])

    def test_cleans_both_projects_after_a_restart_error(self):
        def fail_restart():
            raise RuntimeError("restart failure")

        with self.assertRaisesRegex(RuntimeError, "^restart failure$"):
            self.run_journey(self.browser, fail_restart)
        self.assertEqual(self.install_count, 0)
