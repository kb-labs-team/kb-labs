import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from worktree_host_steps import check_worktree_host_cwd


class WorktreeHostTest(unittest.TestCase):
    def test_local_and_secured_require_owner_control_and_foreign_rejections(self):
        for secured in (False, True):
            with self.subTest(secured=secured):
                calls = []

                def post(gateway, path, payload, token, env):
                    calls.append((path, payload, token))
                    if path == "/auth/login/cli":
                        return 200, json.dumps({"accessToken": "fixture-access-token-long"}).encode()
                    if secured and not token:
                        return 401, b"{}"
                    if payload["cwd"] == "/worktree":
                        event = {"type": "execution:done", "exitCode": 0, "metadata": {
                            "executionOwner": "project-runtime", "projectId": "prj_owner"}}
                        return 200, (json.dumps(event) + "\n").encode()
                    return 403, b'{"ok":false,"error":{"code":"KB_AUTH_FORBIDDEN"}}'

                error = check_worktree_host_cwd(
                    "http://127.0.0.1:1234", "prj_owner", Path("/worktree"), [Path("/other"), Path("/outside")],
                    env={"KB_JOURNEY_ADMIN_EMAIL": "admin@example.test",
                         "KB_JOURNEY_ADMIN_PASSWORD": "fixture-password-long"},
                    secured=secured, post=post)
                self.assertIsNone(error)
                execution = [call for call in calls if call[0].endswith("/commands/execute")]
                self.assertEqual([call[1]["cwd"] for call in execution][-3:], ["/worktree", "/other", "/outside"])
                self.assertTrue(all(call[1]["input"]["flags"]["dry-run"] for call in execution))
                self.assertTrue(all(call[0] == "/api/v1/projects/prj_owner/rest/commands/execute" for call in execution))
                self.assertEqual(bool(calls[0][0] == "/auth/login/cli"), secured)

    def test_rejects_untyped_denial_and_wrong_owner(self):
        for wrong_owner in (False, True):
            with self.subTest(wrong_owner=wrong_owner):
                def post(gateway, path, payload, token, env):
                    if payload["cwd"] == "/worktree":
                        event = {"type": "execution:done", "exitCode": 0, "metadata": {
                            "executionOwner": "project-runtime",
                            "projectId": "prj_other" if wrong_owner else "prj_owner"}}
                        return 200, json.dumps(event).encode()
                    return 403, b'{"ok":false,"error":{"code":"OTHER"}}'

                self.assertIsNotNone(check_worktree_host_cwd(
                    "http://127.0.0.1:1234", "prj_owner", Path("/worktree"), [Path("/other")],
                    env={}, secured=False, post=post))

    def test_secured_login_failure_does_not_expose_credentials(self):
        error = check_worktree_host_cwd(
            "http://127.0.0.1:1234", "prj_owner", Path("/worktree"), [Path("/other")],
            env={"KB_JOURNEY_ADMIN_EMAIL": "admin@example.test",
                 "KB_JOURNEY_ADMIN_PASSWORD": "fixture-password-long"},
            secured=True, post=lambda *args: (401, b"fixture-password-long"))
        self.assertIn("HTTP 401", error)
        self.assertNotIn("fixture-password-long", error)


if __name__ == "__main__":
    unittest.main()
