from __future__ import annotations

import json
import os
import shlex
import subprocess
import sys
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from service_steps import Journey
from worktree_steps import run_worktree_steps


class WorktreeStepsTest(unittest.TestCase):
    def setUp(self):
        for target, result in (
            ("worktree_steps.installed_fixture", nullcontext()),
            ("worktree_steps.reserve_gateway_ports", nullcontext("http://127.0.0.1:12345")),
            ("worktree_steps.active_platform_root", Path("/tmp")),
            ("worktree_steps._gateway_mode", "local"),
            ("worktree_steps.check_worktree_host_cwd", None),
        ):
            mock = patch(target, return_value=result)
            mock.start()
            self.addCleanup(mock.stop)

    # case: S-198.5, S-198.6, S-198.7
    def test_registered_and_unregistered_git_worktree_responses(self):
        commands = []
        workflow_definitions = []

        def fake_run(args, *, cwd, env, **kwargs):
            commands.append((args, Path(cwd), env))
            if args[1:3] in (["marketplace", "install"], ["adapter", "bind"]) or args[1:2] == ["restart"]:
                if args[1:3] != ["marketplace", "install"] or "workspace-worktree" in args[3]:
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True}), "")
            if args[1:3] == ["project", "add"]:
                project_id = {"other-project": "prj_other", "registered": "prj_nested"}.get(Path(cwd).name, "prj_fixture")
                stdout = json.dumps({"ok": True, "data": {"project": {"id": project_id}}})
                return subprocess.CompletedProcess(args, 0, stdout, "")
            if args[1:3] in (["marketplace", "install"], ["marketplace", "uninstall"]):
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {}}), "")
            if args[1:3] == ["commit", "commit"]:
                if Path(cwd).name in ("nested-worktree", "bare.git"):
                    return subprocess.CompletedProcess(args, 1, json.dumps({"ok": False, "error": {
                        "code": "KB_PROJECT_UNKNOWN", "message": "Project is not registered.", "hint": "kb project add"}}), "")
                stdout = json.dumps({"ok": True, "data": {"plan": {"repoRoot": str(cwd),
                    "metadata": {"totalCommits": 0}}}})
                return subprocess.CompletedProcess(args, 0, stdout, "")
            if args[1:3] == ["workflow", "lint"]:
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True}), "")
            if args[1:3] == ["config", "set"]:
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True}), "")
            if args[1:3] == ["workflow", "run"]:
                package = json.loads((Path(cwd) / "package.json").read_text())
                self.assertEqual(package["name"], "worktree-journey-fixture")
                self.assertEqual(package["dependencies"], {})
                lock = (Path(cwd) / "pnpm-lock.yaml").read_text()
                self.assertIn("lockfileVersion: '9.0'", lock)
                self.assertIn("  .: {}", lock)
                definition = (Path(cwd) / ".kb/workflows/worktree-probe.yml").read_text()
                workflow_definitions.append(definition)
                self.assertIn(f'KB_HOME: {json.dumps(env["KB_HOME"])}', definition)
                self.assertIn("plugins.commit.scope.scopes", definition)
                command = json.loads(definition.split("command: ", 1)[1])
                probe = shlex.split(command)[:3]
                probe_env = {**os.environ, "KB_PLATFORM_ROOT": "/tmp", "KB_WORKSPACE_ROOT": str(cwd)}
                self.assertEqual(subprocess.run(probe, env=probe_env, capture_output=True).returncode, 0)
                probe_env["KB_WORKSPACE_ROOT"] = str(Path(cwd).parents[1] / "registered-repository")
                self.assertNotEqual(subprocess.run(probe, env=probe_env, capture_output=True).returncode, 0)
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {"runId": "run-fixture"}}), "")
            if args[1:3] == ["workflow", "runs"]:
                return subprocess.CompletedProcess(args, 0, "Run SUCCESS.\n", "")
            if args[1:3] == ["project", "remove"]:
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True}), "")
            if args[1:3] == ["project", "show"] and Path(cwd).name == "registered":
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                    "project": {"id": "prj_nested"}}}), "")
            return subprocess.CompletedProcess(
                args, 1,
                json.dumps({"ok": False, "error": {"code": "KB_PROJECT_UNKNOWN", "message": "Project is not registered.", "hint": "Register it with kb project add <path>."}}),
                "",
            )

        journey = Journey("local", "worktree-fixture")
        run_worktree_steps(journey, "/installed/kb", platform_root="/installed/platform",
                           registry="http://candidate.test:4873",
                           env={"KB_JOURNEY_ADMIN_PASSWORD": "fixture"}, runner=fake_run)

        result = journey.result()
        self.assertEqual(result.status, "PASS", result.first_failure)
        self.assertEqual({claim["claimId"] for claim in result.case_run["claims"]},
                         {"S-198.5", "S-198.6", "S-198.7"})
        worktree_commands = [item for item in commands if item[1].name == "registered-worktree"]
        self.assertEqual(worktree_commands[0][0][1:3], ["commit", "commit"])
        self.assertEqual(worktree_commands[0][2]["KB_PLATFORM_ROOT"], "/tmp")
        self.assertEqual(worktree_commands[0][2]["KB_PROJECT_ID"], "prj_other")
        self.assertNotIn("KB_WORKSPACE_ROOT", worktree_commands[0][2])
        self.assertEqual(worktree_commands[1][0][1:3], ["workflow", "lint"])
        self.assertEqual(worktree_commands[2][0][1:3], ["workflow", "run"])
        self.assertEqual(worktree_commands[3][0][1:3], ["workflow", "runs"])
        installs = [item for item in commands if item[0][1:3] == ["marketplace", "install"]
                    and "@kb-labs/commit@" in item[0][3]]
        uninstalls = [item for item in commands if item[0][1:3] == ["marketplace", "uninstall"]]
        self.assertEqual({item[1] for item in installs}, {item[1] for item in uninstalls})
        self.assertEqual(len(workflow_definitions), 1)
        self.assertIn("/installed/kb project show --json", workflow_definitions[0])
        workflow_command = json.loads(workflow_definitions[0].split("command: ", 1)[1])
        self.assertIn("--show-toplevel", workflow_command)
        self.assertIn("--git-common-dir", workflow_command)
        self.assertIn("--git-dir", workflow_command)
        self.assertIn("/tmp", workflow_command)
        self.assertNotIn('test "$KB_WORKSPACE_ROOT" = "$PWD"', workflow_command)
        self.assertIn("/installed/kb config get --scope platform platform.adapters.storage --json", workflow_command)
        self.assertEqual(len(installs), 2)
        config_sets = [item for item in commands if item[0][1:3] == ["config", "set"]]
        self.assertIn("plugins.commit.scope.scopes", config_sets[0][0])
        self.assertEqual(len([item for item in commands if item[0][1:3] == ["project", "remove"]]), 3)


    def test_registration_is_removed_when_plugin_install_fails(self):
        calls = []

        def fake_run(args, *, cwd, env, **kwargs):
            calls.append(args)
            if args[1:3] == ["project", "add"]:
                project_id = "prj_other" if Path(cwd).name == "other-project" else "prj_main"
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                    "project": {"id": project_id}}}), "")
            if args[1:3] == ["marketplace", "install"] and "@kb-labs/commit@" in args[3]:
                return subprocess.CompletedProcess(args, 1, "", "install failed")
            return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True}), "")

        journey = Journey("local", "worktree-install-failure")
        run_worktree_steps(journey, "/installed/kb", platform_root="/installed/platform",
                           registry="http://candidate.test:4873",
                           env={"KB_JOURNEY_ADMIN_PASSWORD": "fixture"}, runner=fake_run)
        self.assertEqual(journey.result().status, "FAIL")
        self.assertEqual(len([args for args in calls if args[1:3] == ["project", "remove"]]), 2)

    def test_secured_fixture_installs_secured_mode_and_logs_in_before_commands(self):
        calls = []

        def fake_run(args, **kwargs):
            calls.append((args, kwargs))
            return subprocess.CompletedProcess(args, 1, "", "")

        journey = Journey("secured", "worktree-secured-login")
        with patch("worktree_steps._gateway_mode", return_value="secured"), \
                patch("worktree_steps.installed_fixture", return_value=nullcontext()) as installed:
            run_worktree_steps(journey, "/installed/kb", platform_root="/installed/platform",
                               registry="http://candidate.test:4873",
                               mode="secured", env={"KB_JOURNEY_ADMIN_EMAIL": "admin@example.test",
                                                    "KB_JOURNEY_ADMIN_PASSWORD": "fixture-password-long"},
                               runner=fake_run)
        self.assertEqual(installed.call_args.kwargs["scenario_answers"],
                         {"access.mode": "secured", "admin.email": "admin@example.test", "admin.tenant": "journey"})
        self.assertEqual(installed.call_args.kwargs["registry"], "http://candidate.test:4873")
        self.assertEqual(installed.call_args.kwargs["marketplace_npm_url"], "http://candidate.test:4873")
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0][1:3], ["auth", "login"])
        self.assertIn("--password-stdin", calls[0][0])
        self.assertNotIn("fixture-password-long", calls[0][0])
        self.assertEqual(calls[0][1]["input"], "fixture-password-long\n")
        self.assertEqual(journey.result().status, "FAIL")


if __name__ == "__main__":
    unittest.main()
