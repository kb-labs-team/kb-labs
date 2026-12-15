"""Exercise the installed CLI's configured Host project binding."""
from __future__ import annotations

import os
import json
import tempfile
import threading
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable

from invocations import (decode_ux_error_result, decode_ux_success_result,
                         read_ux_cli_result, run_command)
from service_steps import Journey


def run_configured_project_gateway_step(
    journey: Journey, cli: str | Path, *, platform_root: str, gateway_url: str,
    env: dict[str, str], runner: Callable = run_command,
) -> None:
    child_env = {**env, "KB_PLATFORM_ROOT": platform_root}

    def verify() -> str | None:
        with tempfile.TemporaryDirectory(prefix="kb-configured-gateway-journey-") as temp, ExitStack() as cleanup:
            root = Path(temp)
            shared = root / "host-project"
            shared.mkdir()

            def command(args: list[str], cwd: Path, command_env: dict[str, str]):
                return runner([str(cli), *args], cwd=cwd, env=command_env,
                              capture_output=True, text=True, check=False, timeout=90)

            registered = command(["project", "add", str(shared), "--json"], shared, child_env)
            if registered.returncode:
                return f"project registration failed: {(registered.stderr or registered.stdout).strip()}"

            def unregister() -> None:
                removed = command(["project", "remove", str(shared), "--yes", "--json"], shared, child_env)
                if removed.returncode:
                    raise RuntimeError(f"could not unregister configured Gateway fixture: {(removed.stderr or removed.stdout).strip()}")

            cleanup.callback(unregister)
            try:
                shared_id = decode_ux_success_result(read_ux_cli_result(registered))["project"]["id"]
                args = ["workflow", "runs", "list", "--gateway-url", gateway_url, "--json"]
                matched = command(args, shared, child_env)
                if matched.returncode:
                    return f"configured Host project binding failed: {(matched.stderr or matched.stdout).strip()}"
                payload = decode_ux_success_result(read_ux_cli_result(matched))
                if not isinstance(payload, (list, dict)):
                    return "configured Host returned no workflow list"

                # Fault injection at the HTTP response boundary keeps the installed CLI,
                # authentication and real Host identity checks in the execution path.
                preload = root / "gateway-faults.cjs"
                evidence = root / "gateway-requests.jsonl"
                preload.write_text(_GATEWAY_FAULT_PRELOAD, encoding="utf-8")
                for mode in ("identity", "root", "status", "unavailable"):
                    evidence.unlink(missing_ok=True)
                    fault_env = {**child_env, "KB_JOURNEY_GATEWAY_FAULT": mode,
                                 "KB_JOURNEY_GATEWAY_EVIDENCE": str(evidence),
                                 "KB_JOURNEY_GATEWAY_URL": gateway_url,
                                 "KB_JOURNEY_GATEWAY_PROJECT": shared_id,
                                 "NODE_OPTIONS": (child_env.get("NODE_OPTIONS", "") + f" --require={preload}").strip()}
                    rejected = command(args, shared, fault_env)
                    events = [json.loads(line) for line in evidence.read_text().splitlines()] if evidence.exists() else []
                    expected = "identity" if mode == "identity" else "project"
                    try:
                        error = decode_ux_error_result(read_ux_cli_result(rejected))
                    except (ValueError, KeyError, TypeError):
                        error = {}
                    expected_code = ("KB_HOST_IDENTITY_MISMATCH" if mode == "identity" else
                                     "KB_RUNTIME_WORKFLOW_PROJECT_ID_REQUIRED" if mode in ("root", "status") else None)
                    if (rejected.returncode == 0 or not error.get("code") or
                            (expected_code and error.get("code") != expected_code) or
                            expected not in events or "workflow" in events):
                        return f"configured Gateway did not fail closed for {mode} fault (events: {events})"
            except (ValueError, KeyError, TypeError) as error:
                return f"configured Gateway response was invalid: {error}"
        return None

    journey.step("confirm configured Host project registration before workflow execution", "workflow",
                 verify, cases=["S-198.14"])

    def reject_untrusted_gateway() -> str | None:
        requests: list[str] = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append(self.path)
                self.send_error(403)

            def do_POST(self):
                requests.append(self.path)
                self.send_error(403)

            def log_message(self, format, *args):
                pass

        with tempfile.TemporaryDirectory(prefix="kb-untrusted-gateway-") as temp, ExitStack() as cleanup:
            root = Path(temp)
            project = root / "project"
            project.mkdir()
            registered = runner([str(cli), "project", "add", str(project), "--json"], cwd=project,
                                env=child_env, capture_output=True, text=True, check=False, timeout=90)
            if registered.returncode:
                return "could not register project for untrusted Gateway check"
            def unregister() -> None:
                removed = runner([str(cli), "project", "remove", str(project), "--yes", "--json"],
                                 cwd=project, env=child_env, capture_output=True, text=True, check=False, timeout=90)
                if removed.returncode:
                    raise RuntimeError("could not unregister untrusted Gateway fixture")
            cleanup.callback(unregister)
            with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    url = f"http://127.0.0.1:{server.server_port}"
                    result = runner([str(cli), "workflow", "runs", "list", "--gateway-url", url, "--json"],
                                    cwd=project, env=child_env, capture_output=True, text=True,
                                    check=False, timeout=90)
                finally:
                    server.shutdown()
                    thread.join()
            try:
                error = decode_ux_error_result(read_ux_cli_result(result))
            except (ValueError, KeyError, TypeError):
                return "untrusted Gateway did not return a typed CLI error"
            if (result.returncode == 0 or error.get("code") != "KB_RUNTIME_WORKFLOW_PROJECT_ID_REQUIRED"
                    or "without the override" not in error.get("hint", "")):
                return "untrusted Gateway did not return the required project binding error and hint"
            if requests:
                return "CLI sent a request to the untrusted Gateway"
        return None

    journey.step("reject untrusted Gateway without sending a project ID", "workflow",
                 reject_untrusted_gateway, cases=["S-198.13"])


_GATEWAY_FAULT_PRELOAD = r"""
const fs = require('node:fs');
const original = globalThis.fetch;
const origin = new URL(process.env.KB_JOURNEY_GATEWAY_URL).origin;
const project = '/api/v1/projects/' + encodeURIComponent(process.env.KB_JOURNEY_GATEWAY_PROJECT);
globalThis.fetch = async function(input, init) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const mode = process.env.KB_JOURNEY_GATEWAY_FAULT;
  let event;
  if (url.origin === origin) {
    if (url.pathname === '/health/identity') event = 'identity';
    else if (url.pathname === project) event = 'project';
    else if (url.pathname.includes('/workflow')) event = 'workflow';
  }
  if (event) fs.appendFileSync(process.env.KB_JOURNEY_GATEWAY_EVIDENCE, JSON.stringify(event) + '\n');
  const response = await original.call(this, input, init);
  if (!response.ok) return response;
  if (event === 'identity' && mode === 'identity') {
    const body = await response.json();
    body.data.installationId = 'journey-mismatched-installation';
    return Response.json(body);
  }
  if (event === 'project' && ['root', 'status', 'unavailable'].includes(mode)) {
    if (mode === 'unavailable') return Response.json({ok: false, error: {code: 'KB_HOST_UNREACHABLE'}}, {status: 503});
    const body = await response.json();
    if (mode === 'root') body.data.path = '/journey-mismatched-root';
    if (mode === 'status') body.data.status = 'disabled';
    return Response.json(body);
  }
  return response;
};
"""
