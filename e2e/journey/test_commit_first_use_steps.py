import json
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from commit_first_use_steps import _find_plan, run_commit_first_use_steps
from service_steps import Journey


class CommitFirstUseJourneyTests(unittest.TestCase):
    def test_preview_plan_must_be_the_top_level_commit_run_output_field(self):
        plan = {"metadata": {"llmUsed": True}, "commits": []}

        self.assertIs(_find_plan({"plan": plan, "applied": False}), plan)
        self.assertIsNone(_find_plan({"diagnostics": {"plan": plan}, "applied": False}))
        self.assertIsNone(_find_plan({"diagnostics": [{"plan": plan}], "applied": False}))

    def test_isolated_flow_claims_install_discovery_preview_and_removal(self):
        version = "2.120.1"
        resolved_version = "3.0.0"
        candidate_integrity = "sha512-candidate-test-integrity"
        calls = []
        project_path = []

        def result(command, code, data, *, error=False):
            envelope = {"ok": False, "error": data} if error else {"ok": True, "data": data}
            return subprocess.CompletedProcess(command, code, json.dumps(envelope), "")

        def runner(command, *, cwd, env, timeout, **_kwargs):
            cwd = Path(cwd)
            calls.append(tuple(command))
            if command[0] == "git":
                return subprocess.run(command, cwd=cwd, env=env, capture_output=True, text=True, check=False)
            self.assertEqual(Path(env["KB_PROJECT_ROOT"]), cwd)
            args = command[1:]
            lock_path = cwd / ".kb" / "marketplace.lock"
            lock_path.parent.mkdir(parents=True, exist_ok=True)
            lock = json.loads(lock_path.read_text()) if lock_path.exists() else {"plugins": {}}
            if args[:2] == ["project", "add"]:
                project_path.append(cwd)
                return result(command, 0, {"project": {"id": "prj_s350_test"}})
            if args[:2] == ["marketplace", "install"]:
                requested_version = args[2].rsplit("@", 1)[1] if "@" in args[2][1:] else None
                installed_version = requested_version or resolved_version
                lock["plugins"]["@kb-labs/commit"] = {
                    "package": "@kb-labs/commit", "version": installed_version,
                    "integrity": candidate_integrity if requested_version == version else "sha512-latest-test",
                    "enabled": True,
                }
                lock_path.write_text(json.dumps(lock), encoding="utf-8")
                return result(command, 0, {"scope": "project", "installed": [
                    {"id": "@kb-labs/commit", "version": installed_version},
                ]})
            if args[:3] == ["marketplace", "plugins", "list"]:
                entries = ([{"id": "@kb-labs/commit", "version": resolved_version, "enabled": True}]
                           if "@kb-labs/commit" in lock["plugins"] else [])
                return result(command, 0, {"entries": entries})
            if args[:3] == ["commit", "plan", "show"]:
                if "@kb-labs/commit" in lock["plugins"]:
                    if "--json" not in args:
                        return subprocess.CompletedProcess(
                            command, 0,
                            "No commit plan found. Run `kb commit plan create` to create one.\n", "")
                    return result(command, 0, {"hasPlan": False})
                return result(command, 2, {"code": "KB_RUNTIME_UNKNOWN_COMMAND",
                                           "message": "Unknown command commit plan show"}, error=True)
            if args[:3] == ["commit", "commit", "--dry-run"]:
                return result(command, 0, {"applied": False, "plan": {
                    "metadata": {"llmUsed": True},
                    "commits": [{"type": "chore", "scope": "e2e",
                                 "message": "use deterministic journey plan"}],
                }})
            if args[:2] == ["marketplace", "uninstall"]:
                lock["plugins"].pop("@kb-labs/commit", None)
                lock_path.write_text(json.dumps(lock), encoding="utf-8")
                return result(command, 0, {})
            if args[:2] == ["project", "remove"]:
                return result(command, 0, {})
            raise AssertionError(f"unhandled command: {command}")

        journey = Journey("local", "s350-test")
        run_commit_first_use_steps(
            journey, "/unused/shared-project", "/fake/kb", "http://registry.test",
            runner, {"HOME": "/tmp", "KB_PROJECT_ROOT": "/shared/project",
                    "KB_PROJECT_ID": "prj_shared"},
            {"package": "@kb-labs/commit", "version": version},
            {"package": "@kb-labs/commit", "version": version, "integrity": candidate_integrity},
        )
        self.assertTrue(project_path)
        self.assertFalse(project_path[0].parent.exists(), "isolated project fixture must be cleaned up")

        claims = {case_id: step for step in journey.steps for case_id in step.cases}
        for case_id in ("S-350.1", "S-350.2", "S-350.3", "S-350.4", "S-350.5", "S-350.6"):
            self.assertIn(case_id, claims)
            self.assertEqual(claims[case_id].status, "PASS", claims[case_id].message)
        self.assertTrue(any("marketplace", "install", "@kb-labs/commit", "--scope", "project", "--json") == call[1:]
                        for call in calls)
        self.assertIn(("/fake/kb", "marketplace", "install", "@kb-labs/commit@2.120.1",
                       "--scope", "project", "--json"), calls)
        self.assertIn(("/fake/kb", "commit", "commit", "--dry-run", "--json"), calls)


if __name__ == "__main__":
    unittest.main()
