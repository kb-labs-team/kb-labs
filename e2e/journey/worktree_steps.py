"""Installed-platform checks for workflow execution inside git worktrees."""
from __future__ import annotations

import json
import os
import shlex
import tempfile
from contextlib import ExitStack
from pathlib import Path
from typing import Callable

from invocations import (decode_ux_error_result, decode_ux_success_result, read_ux_cli_result,
                         run_command)
from service_steps import Journey
from kb_invocation import kb_command
from commit_fixture import commit_fixture_source_version
from worktree_host_steps import check_worktree_host_cwd


def _git(args: list[str], cwd: Path) -> None:
    result = run_command(["git", *args], cwd=cwd, env=os.environ.copy(),
                         capture_output=True, text=True, check=False, timeout=30)
    if result.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed in {cwd}: {(result.stderr or result.stdout).strip()}")


def run_worktree_steps(
    journey: Journey,
    cli: str | Path,
    *,
    platform_root: str,
    gateway_url: str,
    env: dict[str, str] | None = None,
    runner: Callable = run_command,
) -> None:
    child_env = dict(os.environ if env is None else env)
    child_env["KB_PLATFORM_ROOT"] = platform_root

    def verify() -> str | None:
        with tempfile.TemporaryDirectory(prefix="kb-worktree-journey-") as temp, ExitStack() as cleanup:
            root = Path(temp)
            repo = root / "registered-repository"
            other = root / "other-project"
            external = root / "external-worktrees"
            checkout = external / "registered-worktree"
            unregistered = root / "unregistered-repository"
            unregistered_checkout = external / "unregistered-worktree"
            repo.mkdir()
            other.mkdir()
            external.mkdir()
            (repo / ".kb" / "workflows").mkdir(parents=True)
            (repo / ".kb" / "workflows" / "worktree-probe.yml").write_text(
                "name: worktree-probe\nversion: 1.0.0\non:\n  manual: true\njobs:\n"
                "  probe:\n    runsOn: local\n    steps:\n"
                "      - name: Check roots\n        id: roots\n"
                "        uses: builtin:shell\n        with:\n"
                f"          command: '{shlex.join(kb_command(['workflow', 'defs', 'list', '--json'], executable=cli))} >/dev/null && test -n \"$KB_PLATFORM_ROOT\" && test \"$KB_WORKSPACE_ROOT\" = \"$PWD\"'\n",
                encoding="utf-8",
            )
            _git(["init", "-b", "main"], repo)
            _git(["config", "user.email", "journey@example.test"], repo)
            _git(["config", "user.name", "Journey"], repo)
            _git(["add", "."], repo)
            _git(["commit", "-m", "fixture"], repo)

            add = runner([str(cli), "project", "add", str(repo), "--json"], cwd=repo,
                         env=child_env, capture_output=True, text=True, check=False, timeout=90)
            if add.returncode != 0:
                return f"kb project add failed for worktree fixture: {(add.stderr or add.stdout).strip()}"
            def cleanup_project(path: Path) -> None:
                result = runner([str(cli), "project", "remove", str(path), "--yes", "--json"], cwd=path,
                                env=child_env, capture_output=True, text=True, check=False, timeout=90)
                if result.returncode:
                    raise RuntimeError(f"could not unregister worktree fixture: {(result.stderr or result.stdout).strip()}")
            cleanup.callback(cleanup_project, repo)
            try:
                project_data = decode_ux_success_result(read_ux_cli_result(add))
                project_id = project_data["project"]["id"]
            except (ValueError, KeyError, TypeError) as error:
                return f"kb project add returned no project ID for worktree fixture: {error}"

            other_add = runner([str(cli), "project", "add", str(other), "--json"], cwd=other,
                               env=child_env, capture_output=True, text=True, check=False, timeout=90)
            if other_add.returncode:
                return "could not register conflicting project B"
            cleanup.callback(cleanup_project, other)
            try:
                other_id = decode_ux_success_result(read_ux_cli_result(other_add))["project"]["id"]
            except (ValueError, KeyError, TypeError):
                return "project B registration returned no project ID"
            if other_id == project_id:
                return "fixture projects A and B have the same ID"
            nested_id = None
            nested = root / "nested-repository" / "registered"

            # The worker must resolve the owner from its own worktree. Check the
            # project ID in the step, alongside a platform-scoped command.
            check_id = f"const fs=require('fs');const x=JSON.parse(fs.readFileSync(0,'utf8'));if(x.data?.project?.id!=={json.dumps(project_id)})process.exit(1)"
            command = (f'cd "$KB_WORKSPACE_ROOT" && '
                       f"test -n \"$KB_PLATFORM_ROOT\" && test \"$KB_WORKSPACE_ROOT\" = \"$PWD\" && "
                       f"{shlex.join(kb_command(['project', 'show', '--json'], executable=cli))} | node -e {shlex.quote(check_id)} && "
                       f"{shlex.join(kb_command(['config', 'show', '--scope', 'platform', '--json'], executable=cli))} >/dev/null")
            (repo / ".kb/workflows/worktree-probe.yml").write_text(
                "name: worktree-probe\nversion: 1.0.0\non:\n  manual: true\njobs:\n"
                "  probe:\n    runsOn: local\n    steps:\n"
                "      - name: Check roots\n        id: roots\n        uses: builtin:shell\n        with:\n"
                f"          command: {json.dumps(command)}\n", encoding="utf-8",
            )
            _git(["add", "."], repo)
            _git(["commit", "-m", "verify workflow context"], repo)
            _git(["worktree", "add", "--detach", str(checkout), "main"], repo)

            def install_plugin(path: Path) -> str | None:
                workspace = Path(child_env.get("KB_JOURNEY_WORKSPACE_ROOT", Path(__file__).resolve().parents[2]))
                version = commit_fixture_source_version(workspace)
                installed = runner([str(cli), "marketplace", "install", f"@kb-labs/commit@{version}",
                                    "--scope", "project", "--json"], cwd=path, env=child_env,
                                   capture_output=True, text=True, check=False, timeout=180)
                if installed.returncode:
                    return f"could not install project Commit plugin: {(installed.stderr or installed.stdout).strip()}"
                def uninstall_plugin() -> None:
                    result = runner([str(cli), "marketplace", "uninstall", "@kb-labs/commit",
                                     "--scope", "project", "--json"], cwd=path, env=child_env,
                                    capture_output=True, text=True, check=False, timeout=180)
                    if result.returncode:
                        raise RuntimeError("could not uninstall worktree fixture Commit plugin")
                cleanup.callback(uninstall_plugin)
                return None

            install_error = install_plugin(repo)
            if install_error:
                return install_error

            step_env = {
                **child_env,
                "KB_PROJECT_ID": other_id,
            }
            for key in ("KB_PROJECT_ROOT", "KB_WORKSPACE_ROOT"):
                step_env.pop(key, None)
            plugin = runner([str(cli), "commit", "commit", "--dry-run", "--json"], cwd=checkout,
                            env=step_env, capture_output=True, text=True, check=False, timeout=180)
            if plugin.returncode:
                return f"installed commit plugin failed in worktree: {(plugin.stderr or plugin.stdout).strip()}"
            host_error = check_worktree_host_cwd(
                gateway_url, project_id, checkout, [other, root],
                env=child_env, secured=journey.mode == "secured",
            )
            if host_error:
                return host_error
            try:
                plan = decode_ux_success_result(read_ux_cli_result(plugin))["plan"]
                if Path(plan["repoRoot"]).resolve() != checkout.resolve() or plan["metadata"]["totalCommits"] != 0:
                    return "commit plugin did not use the clean worktree"
            except (ValueError, KeyError, TypeError):
                return "commit plugin returned no worktree plan"
            lint = runner([str(cli), "workflow", "lint", "--json"], cwd=checkout,
                          env=step_env,
                          capture_output=True, text=True, check=False, timeout=90)
            if lint.returncode != 0:
                return f"built-in workflow command failed from worktree: {(lint.stderr or lint.stdout).strip()}"

            run = runner([str(cli), "workflow", "run", "--workflow-id=worktree-probe", "--json"], cwd=checkout,
                         env=step_env, capture_output=True, text=True, check=False, timeout=180)
            if run.returncode != 0:
                return f"workflow run from registered worktree failed: {(run.stderr or run.stdout).strip()}"
            try:
                run_payload = decode_ux_success_result(read_ux_cli_result(run))
                run_id = run_payload.get("runId") if isinstance(run_payload, dict) else None
                if not run_id:
                    return "workflow run from worktree returned no run ID"
            except ValueError as error:
                return f"workflow run from worktree returned an invalid UX result: {error}"
            watch = runner([str(cli), "workflow", "runs", "watch", run_id], cwd=checkout,
                           env=step_env, capture_output=True, text=True, check=False, timeout=180)
            if watch.returncode != 0 or "Run SUCCESS." not in watch.stdout:
                return f"worktree workflow step did not finish successfully: {(watch.stderr or watch.stdout).strip()}"

            unregistered.mkdir()
            _git(["init", "-b", "main"], unregistered)
            _git(["config", "user.email", "journey@example.test"], unregistered)
            _git(["config", "user.name", "Journey"], unregistered)
            (unregistered / "README.md").write_text("unregistered fixture\n", encoding="utf-8")
            _git(["add", "README.md"], unregistered)
            _git(["commit", "-m", "fixture"], unregistered)
            _git(["worktree", "add", "--detach", str(unregistered_checkout), "main"], unregistered)
            unknown = runner([str(cli), "project", "show", "--json"], cwd=unregistered_checkout,
                             env=child_env, capture_output=True, text=True, check=False, timeout=90)
            try:
                error = decode_ux_error_result(read_ux_cli_result(unknown))
            except (ValueError, KeyError, TypeError) as error:
                return f"unregistered worktree did not return a typed project error: {error}"
            if unknown.returncode == 0 or error.get("code") != "KB_PROJECT_UNKNOWN":
                return "unregistered worktree did not return KB_PROJECT_UNKNOWN"
            if "kb project add" not in error.get("hint", ""):
                return "unregistered worktree error did not include a kb project add hint"

            outer = nested.parent
            nested.mkdir(parents=True)
            (nested / "README.md").write_text("nested fixture\n", encoding="utf-8")
            _git(["init", "-b", "main"], outer)
            _git(["config", "user.email", "journey@example.test"], outer)
            _git(["config", "user.name", "Journey"], outer)
            _git(["add", "."], outer)
            _git(["commit", "-m", "fixture"], outer)
            nested_worktree = external / "nested-worktree"
            _git(["worktree", "add", "--detach", str(nested_worktree), "main"], outer)
            registered = runner([str(cli), "project", "add", str(nested), "--json"], cwd=nested,
                                env=child_env, capture_output=True, text=True, check=False, timeout=90)
            if registered.returncode == 0:
                cleanup.callback(cleanup_project, nested)
            try:
                nested_id = decode_ux_success_result(read_ux_cli_result(registered))["project"]["id"]
            except (ValueError, KeyError, TypeError):
                return "could not register nested project"
            shown = runner([str(cli), "project", "show", "--json"], cwd=nested_worktree / "registered",
                           env=step_env, capture_output=True, text=True, check=False, timeout=90)
            try:
                shown_id = decode_ux_success_result(read_ux_cli_result(shown))["project"]["id"]
            except (ValueError, KeyError, TypeError):
                return "nested worktree did not resolve its registered project"
            if shown.returncode or shown_id != nested_id:
                return "nested worktree resolved a different project"
            install_error = install_plugin(nested)
            if install_error:
                return install_error
            nested_plugin = runner([str(cli), "commit", "commit", "--dry-run", "--json"],
                                   cwd=nested_worktree / "registered", env=step_env,
                                   capture_output=True, text=True, check=False, timeout=180)
            if nested_plugin.returncode:
                return "installed plugin failed in the registered nested worktree"
            bare = root / "bare.git"
            _git(["init", "--bare", str(bare)], root)
            for outside in (nested_worktree, bare):
                result = runner([str(cli), "commit", "commit", "--dry-run", "--json"], cwd=outside,
                                env=step_env, capture_output=True, text=True, check=False, timeout=90)
                try:
                    outside_error = decode_ux_error_result(read_ux_cli_result(result))
                except (ValueError, KeyError, TypeError):
                    return "outside worktree did not return a typed project error"
                if (result.returncode == 0 or outside_error.get("code") != "KB_PROJECT_UNKNOWN"
                        or "kb project add" not in outside_error.get("hint", "")):
                    return "outside worktree did not reject the plugin with project guidance"
            return None

    journey.step(
        "resolve owner identity and platform tools inside isolated git worktrees",
        "workflow",
        verify,
        cases=["S-198.5", "S-198.6", "S-198.7"],
    )
