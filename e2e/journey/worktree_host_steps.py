"""Verify the installed Host's project command boundary for worktree paths."""
from __future__ import annotations

import json
import urllib.request
from pathlib import Path
from typing import Callable, Mapping
from urllib.parse import urlsplit
from uuid import uuid4

from invocations import open_http, store_report_secret


def _post(gateway: str, path: str, payload: dict, token: str,
          env: Mapping[str, str]) -> tuple[int, bytes]:
    headers = {"Content-Type": "application/json", "Accept": "application/x-ndjson, application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(gateway + path, data=json.dumps(payload).encode(),
                                     headers=headers, method="POST")
    status, body, _ = open_http(urllib.request.urlopen, request, timeout=90, env=env, redact_output=True)
    return status, body


def check_worktree_host_cwd(
    gateway: str,
    project_id: str,
    worktree: Path,
    foreign_dirs: list[Path],
    *,
    env: Mapping[str, str],
    secured: bool,
    post: Callable = _post,
) -> str | None:
    """Exercise the real project command route, including an accepted control."""
    origin = urlsplit(gateway)
    if origin.scheme != "http" or origin.hostname not in {"127.0.0.1", "localhost", "::1"}:
        return "worktree Host fixture requires a loopback Gateway"
    if not foreign_dirs:
        return "worktree Host fixture requires at least one foreign directory"
    report_env = dict(env)
    token = ""
    try:
        if secured:
            email = report_env.get("KB_JOURNEY_ADMIN_EMAIL", "")
            password = report_env.get("KB_JOURNEY_ADMIN_PASSWORD", "")
            if not email or not password:
                return "secured worktree Host fixture needs bootstrap administrator credentials"
            login_status, login_body = post(gateway, "/auth/login/cli", {"email": email, "password": password}, "", report_env)
            if login_status not in {200, 201}:
                return f"worktree Host login returned HTTP {login_status}"
            login = json.loads(login_body)
            token = login.get("accessToken") if isinstance(login, dict) else ""
            if not isinstance(token, str) or not token:
                return "worktree Host login returned no access token"
            store_report_secret(report_env, "KB_JOURNEY_WORKTREE_ACCESS_TOKEN", token, "worktree Host access token")

        route = f"/api/v1/projects/{project_id}/rest/commands/execute"

        def execute(cwd: Path, credential: str) -> tuple[int, bytes]:
            payload = {"requestId": str(uuid4()), "pluginId": "@kb-labs/commit",
                       "commandPath": "commit commit", "cwd": str(cwd),
                       "input": {"argv": [], "flags": {"json": True, "dry-run": True}}}
            return post(gateway, route, payload, credential, report_env)

        if secured:
            status, _ = execute(worktree, "")
            if status not in {401, 403}:
                return f"secured worktree Host accepted an unauthenticated request (HTTP {status})"

        status, body = execute(worktree, token)
        if status != 200:
            return f"worktree Host rejected the owner's worktree (HTTP {status})"
        events = [json.loads(line) for line in body.splitlines() if line.strip()]
        if not any(isinstance(event, dict) and event.get("type") == "execution:done"
                   and event.get("exitCode") == 0
                   and isinstance(event.get("metadata"), dict)
                   and event["metadata"].get("executionOwner") == "project-runtime"
                   and event["metadata"].get("projectId") == project_id for event in events):
            return "worktree Host did not execute the command for its registered owner"

        for directory in foreign_dirs:
            status, body = execute(directory, token)
            if status != 403:
                return f"worktree Host accepted a foreign directory or returned HTTP {status} instead of 403"
            error = json.loads(body)
            if not isinstance(error, dict) or error.get("ok") is not False or not isinstance(error.get("error"), dict) or error["error"].get("code") != "KB_AUTH_FORBIDDEN":
                return "worktree Host did not return KB_AUTH_FORBIDDEN for a foreign directory"
    except (OSError, ValueError, TypeError, KeyError, AssertionError):
        # Never include response bodies, credentials, or transport exception text.
        return "worktree Host request or response was invalid"
    return None
