"""Exercise the installed CLI's configured Host project binding."""
from __future__ import annotations

import os
import shutil
import tempfile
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
        with tempfile.TemporaryDirectory(prefix="kb-configured-gateway-journey-") as temp:
            root = Path(temp)
            shared = root / "host-project"
            local = root / "local-only-project"
            shared.mkdir()
            local.mkdir()
            local_home = root / "local-kb-home"
            local_home.mkdir(mode=0o700)
            # The registry follows KB_HOME, as do the saved Gateway credentials.
            # Keep the temporary registry isolated while using the same session.
            auth_home = Path(child_env.get("KB_HOME") or Path(child_env.get("HOME", str(Path.home()))) / ".kb")
            for name in ("session.json", "credentials.json"):
                source = auth_home / name
                if source.is_file():
                    destination = local_home / name
                    shutil.copyfile(source, destination)
                    destination.chmod(0o600)
            local_env = {**child_env, "KB_HOME": str(local_home)}

            def command(args: list[str], cwd: Path, command_env: dict[str, str]):
                return runner([str(cli), *args], cwd=cwd, env=command_env,
                              capture_output=True, text=True, check=False, timeout=90)

            def register(project: Path, command_env: dict[str, str]) -> str:
                result = command(["project", "add", str(project), "--json"], project, command_env)
                if result.returncode:
                    raise ValueError(f"project registration failed: {(result.stderr or result.stdout).strip()}")
                return decode_ux_success_result(read_ux_cli_result(result))["project"]["id"]

            shared_id = None
            failure = None
            try:
                shared_id = register(shared, child_env)
                local_id = register(local, local_env)
                if shared_id == local_id:
                    return "configured Gateway fixtures unexpectedly share an ID"
                args = ["workflow", "runs", "list", "--gateway-url", gateway_url, "--json"]
                matched = command(args, shared, child_env)
                if matched.returncode:
                    failure = f"configured Host project binding failed: {(matched.stderr or matched.stdout).strip()}"
                else:
                    payload = decode_ux_success_result(read_ux_cli_result(matched))
                    if not isinstance(payload, (list, dict)):
                        failure = "configured Host returned no workflow list"
                if failure is None:
                    missing = command(args, local, local_env)
                    error = decode_ux_error_result(read_ux_cli_result(missing))
                    if (missing.returncode == 0 or error.get("code") != "KB_PROJECT_UNKNOWN"
                            or "is not in the registry" not in error.get("message", "")
                            or "kb project add" not in error.get("hint", "")):
                        failure = "local-only registration did not fail with KB_PROJECT_UNKNOWN at the Host"
            except (ValueError, KeyError, TypeError) as error:
                failure = f"configured Gateway response was invalid: {error}"
            finally:
                if shared_id:
                    removed = command(["project", "remove", shared_id, "--yes", "--json"], shared, child_env)
                    if removed.returncode:
                        cleanup = f"could not unregister configured Gateway fixture: {(removed.stderr or removed.stdout).strip()}"
                        failure = f"{failure}; {cleanup}" if failure else cleanup
            return failure

    journey.step("confirm configured Host project registration before workflow execution", "workflow",
                 verify, cases=["S-198.14"])
