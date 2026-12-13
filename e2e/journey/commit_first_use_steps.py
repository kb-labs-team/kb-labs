"""Installed Commit plugin first-use flow for S-350."""
from __future__ import annotations

import json
import tempfile
from pathlib import Path
from typing import Callable

from kb_invocation import kb_command
from service_steps import Journey
from invocations import (
    CompletedProcess,
    decode_ux_error_result,
    decode_ux_success_result,
    invocation_context,
    read_ux_cli_result,
    run_with_runner,
)


PACKAGE = "@kb-labs/commit"
PLAN_MESSAGE = "use deterministic journey plan"


def _payload(result: CompletedProcess[str], command: list[str]) -> dict:
    try:
        envelope = read_ux_cli_result(result)
        payload = decode_ux_success_result(envelope)
    except (ValueError, json.JSONDecodeError) as error:
        raise RuntimeError(f"{' '.join(command)} returned invalid JSON: {error}") from error
    if not isinstance(payload, dict):
        raise RuntimeError(f"{' '.join(command)} returned no JSON object")
    return payload


def _find_plan(value: object) -> dict | None:
    if isinstance(value, dict):
        plan = value.get("plan")
        if isinstance(plan, dict):
            return plan
    return None


def _run(command: list[str], *, cwd: Path, env: dict[str, str], runner,
         step_id: str | None = None, timeout: int = 180) -> CompletedProcess[str]:
    context = invocation_context(step_id=step_id) if step_id else invocation_context()
    with context:
        return run_with_runner(runner, command, cwd=cwd, env=env, timeout=timeout)


def _git(project: Path, env: dict[str, str], runner, *args: str) -> str:
    command = ["git", *args]
    result = run_with_runner(runner, command, cwd=project, env=env, timeout=60)
    if result.returncode:
        raise RuntimeError(f"{' '.join(command)} failed: {(result.stderr or result.stdout).strip()}")
    return result.stdout or ""


def _git_state(project: Path, env: dict[str, str], runner) -> tuple[str, str, str, str, bytes]:
    head = _git(project, env, runner, "rev-parse", "HEAD").strip()
    status = _git(project, env, runner, "status", "--porcelain=v1", "--untracked-files=all")
    staged = _git(project, env, runner, "diff", "--cached", "--binary")
    unstaged = _git(project, env, runner, "diff", "--binary")
    return head, status, staged, unstaged, (project / ".git" / "index").read_bytes()


def run_commit_first_use_steps(
    journey: Journey,
    project_root: str | Path,
    kb_path: str | Path,
    registry: str,
    command_runner: Callable[..., CompletedProcess[str]],
    env: dict[str, str],
    fixture_entry: dict | None,
    candidate_metadata: dict[str, str] | None = None,
) -> None:
    """Prove S-350 in a disposable registered project without mutating shared fixtures."""
    base_env = dict(env)
    base_env["NPM_CONFIG_REGISTRY"] = registry
    version = fixture_entry.get("version") if isinstance(fixture_entry, dict) else None
    if not isinstance(version, str) or not version:
        raise RuntimeError("S-350 requires the published Commit fixture's exact version")
    if (not isinstance(candidate_metadata, dict)
            or candidate_metadata.get("package") != PACKAGE
            or not isinstance(candidate_metadata.get("version"), str)
            or not candidate_metadata.get("version")
            or not isinstance(candidate_metadata.get("integrity"), str)
            or not candidate_metadata.get("integrity", "").startswith("sha512-")):
        raise RuntimeError("S-350 requires candidate Commit package version and integrity metadata")

    temporary = tempfile.TemporaryDirectory(prefix="kb-journey-s350-")
    project = Path(temporary.name) / "project"
    project.mkdir()
    base_env["KB_PROJECT_ROOT"] = str(project)
    base_env.pop("KB_PROJECT_ID", None)
    state: dict[str, object] = {"registered": False, "project_id": None}
    kb = str(kb_path)

    def command(args: list[str], step_id: str, *, timeout: int = 300) -> CompletedProcess[str]:
        return _run(kb_command(args, executable=kb), cwd=project, env=base_env,
                    runner=command_runner, step_id=step_id, timeout=timeout)

    def prepare() -> None:
        _git(project, base_env, command_runner, "init", "--quiet")
        _git(project, base_env, command_runner, "config", "user.name", "Journey Fixture")
        _git(project, base_env, command_runner, "config", "user.email", "journey@example.test")
        seed = project / "README.md"
        seed.write_text("Isolated Commit first-use fixture.\n", encoding="utf-8")
        _git(project, base_env, command_runner, "add", "README.md")
        _git(project, base_env, command_runner, "commit", "-m", "chore: initialize S-350 fixture")
        registration_command = kb_command(["project", "add", str(project), "--json"], executable=kb)
        registration = _run(registration_command, cwd=project, env=base_env,
                            runner=command_runner, step_id="S-350.prepare", timeout=120)
        data = _payload(registration, registration_command)
        project_data = data.get("project")
        project_id = project_data.get("id") if isinstance(project_data, dict) else None
        if registration.returncode or not isinstance(project_id, str) or not project_id:
            raise RuntimeError("kb project add did not return the isolated project's registered ID")
        state["registered"] = True
        state["project_id"] = project_id
        base_env["KB_PROJECT_ID"] = project_id
        lock_path = project / ".kb" / "marketplace.lock"
        if lock_path.exists():
            lock = json.loads(lock_path.read_text(encoding="utf-8"))
            if PACKAGE in lock.get("plugins", {}):
                raise RuntimeError("isolated S-350 project unexpectedly started with Commit installed")

    journey.step("prepare isolated registered S-350 project", "commit-first-use", prepare)

    def install() -> None:
        command_args = ["marketplace", "install", PACKAGE, "--scope", "project", "--json"]
        result = command(command_args, "S-350.1")
        data = _payload(result, kb_command(command_args, executable=kb))
        installed = data.get("installed")
        item = next((entry for entry in installed if isinstance(entry, dict)
                     and entry.get("id") == PACKAGE), None) if isinstance(installed, list) else None
        lock = json.loads((project / ".kb" / "marketplace.lock").read_text(encoding="utf-8"))
        pin = lock.get("plugins", {}).get(PACKAGE)
        installed_version = item.get("version") if isinstance(item, dict) else None
        if (result.returncode or data.get("scope") != "project" or not isinstance(item, dict)
                or not isinstance(installed_version, str) or not installed_version
                or not isinstance(pin, dict) or pin.get("package") != PACKAGE
                or pin.get("version") != installed_version or not pin.get("integrity")):
            raise RuntimeError("S-350.1 did not install the exact Commit package identity and lock pin")
        state["installed_version"] = installed_version

    journey.step("install Commit into the isolated project", "commit-first-use", install,
                 cases=["S-350.1"], requires=("step:prepare isolated registered S-350 project",))

    def listed_entry() -> None:
        args = ["marketplace", "plugins", "list", "--scope", "project", "--json"]
        result = command(args, "S-350.2")
        data = _payload(result, kb_command(args, executable=kb))
        entries = data.get("entries")
        entry = next((item for item in entries if isinstance(item, dict)
                      and item.get("id") == PACKAGE), None) if isinstance(entries, list) else None
        if (result.returncode or not isinstance(entry, dict)
                or entry.get("version") != state.get("installed_version") or entry.get("enabled") is not True):
            raise RuntimeError("S-350.2 project plugin list omitted enabled Commit at its installed version")
        return None

    journey.step("discover installed Commit in project plugin list", "commit-first-use", listed_entry,
                 cases=["S-350.2"], requires=("step:install Commit into the isolated project",))

    def discover_command() -> None:
        human_args = ["commit", "plan", "show"]
        human_result = command(human_args, "S-350.3")
        human_output = (human_result.stdout or "") + (human_result.stderr or "")
        if (human_result.returncode or "No commit plan found." not in human_output
                or "kb commit plan create" not in human_output):
            raise RuntimeError("S-350.3 did not tell the user to run `kb commit plan create`")
        args = ["commit", "plan", "show", "--json"]
        result = command(args, "S-350.3")
        data = _payload(result, kb_command(args, executable=kb))
        if result.returncode or data.get("hasPlan") is not False:
            raise RuntimeError("S-350.3 did not load the installed handler and return its documented empty plan")

    journey.step("discover and invoke the installed Commit plan command", "commit-first-use", discover_command,
                 cases=["S-350.3"], requires=("step:install Commit into the isolated project",))

    def preview() -> None:
        staged = project / "journey-s350" / "change.ts"
        staged.parent.mkdir(parents=True, exist_ok=True)
        staged.write_text("export const firstUse = true;\n", encoding="utf-8")
        state["preview_file"] = staged
        _git(project, base_env, command_runner, "add", str(staged.relative_to(project)))
        state["source_files"] = {path.relative_to(project).as_posix(): path.read_bytes()
                                  for path in project.rglob("*") if path.is_file() and ".git" not in path.parts
                                  and ".kb" not in path.parts}
        before = _git_state(project, base_env, command_runner)
        args = ["commit", "commit", "--dry-run", "--json"]
        result = command(args, "S-350.4")
        data = _payload(result, kb_command(args, executable=kb))
        plan = _find_plan(data)
        commits = plan.get("commits") if isinstance(plan, dict) else None
        expected_commit = next((item for item in commits if isinstance(item, dict)
                                and item.get("type") == "chore" and item.get("scope") == "e2e"
                                and item.get("message") == PLAN_MESSAGE), None) if isinstance(commits, list) else None
        if (result.returncode or not isinstance(plan, dict)
                or plan.get("metadata", {}).get("llmUsed") is not True
                or data.get("applied") is not False or not isinstance(expected_commit, dict)):
            raise RuntimeError("S-350.4 preview did not return the deterministic LLM plan without applying it")
        if _git_state(project, base_env, command_runner) != before:
            raise RuntimeError("S-350.4 dry-run changed the commit, index, staged diff, or working tree")

    journey.step("preview deterministic Commit plan without applying it", "commit-first-use", preview,
                 cases=["S-350.4"], requires=("step:discover and invoke the installed Commit plan command",))

    def remove() -> None:
        uninstall_args = ["marketplace", "uninstall", PACKAGE]
        uninstalled = command(uninstall_args, "S-350.5")
        if uninstalled.returncode:
            raise RuntimeError("S-350.5 could not uninstall Commit from the isolated project")
        lock = json.loads((project / ".kb" / "marketplace.lock").read_text(encoding="utf-8"))
        if PACKAGE in lock.get("plugins", {}):
            raise RuntimeError("S-350.5 project lock still contains Commit after uninstall")
        list_args = ["marketplace", "plugins", "list", "--scope", "project", "--json"]
        listed = command(list_args, "S-350.5")
        entries = _payload(listed, kb_command(list_args, executable=kb)).get("entries")
        if listed.returncode or not isinstance(entries, list) or any(
            isinstance(entry, dict) and entry.get("id") == PACKAGE for entry in entries
        ):
            raise RuntimeError("S-350.5 project plugin list still contains Commit")
        command_args = ["commit", "plan", "show", "--json"]
        unavailable = command(command_args, "S-350.5")
        failure = decode_ux_error_result(read_ux_cli_result(unavailable))
        if (unavailable.returncode != 2 or failure.get("code") != "KB_RUNTIME_UNKNOWN_COMMAND"
                or "commit plan show" not in failure.get("message", "")):
            raise RuntimeError("S-350.5 removed command did not return the typed unknown-command error")
        expected_files = state.get("source_files", {})
        actual_files = {path.relative_to(project).as_posix(): path.read_bytes()
                        for path in project.rglob("*") if path.is_file() and ".git" not in path.parts
                        and ".kb" not in path.parts}
        if actual_files != expected_files:
            raise RuntimeError("S-350.5 project source files changed during install, preview, or uninstall")
        preview_file = state.get("preview_file")
        if not isinstance(preview_file, Path) or preview_file.read_bytes() != b"export const firstUse = true;\n":
            raise RuntimeError("S-350.5 preview fixture file changed or disappeared")

    journey.step("uninstall Commit and verify project command removal", "commit-first-use", remove,
                 cases=["S-350.5"], requires=("step:preview deterministic Commit plan without applying it",))

    def install_candidate() -> None:
        candidate_version = candidate_metadata["version"]
        args = ["marketplace", "install", f"{PACKAGE}@{candidate_version}",
                "--scope", "project", "--json"]
        result = command(args, "S-350.6")
        data = _payload(result, kb_command(args, executable=kb))
        installed = data.get("installed")
        item = next((entry for entry in installed if isinstance(entry, dict)
                     and entry.get("id") == PACKAGE), None) if isinstance(installed, list) else None
        lock = json.loads((project / ".kb" / "marketplace.lock").read_text(encoding="utf-8"))
        pin = lock.get("plugins", {}).get(PACKAGE)
        if (result.returncode or data.get("scope") != "project" or not isinstance(item, dict)
                or item.get("version") != candidate_version or not isinstance(pin, dict)
                or pin.get("package") != PACKAGE or pin.get("version") != candidate_version
                or pin.get("integrity") != candidate_metadata["integrity"]):
            raise RuntimeError("S-350.6 installed Commit does not match candidate package identity, version, or integrity")
        before = _git_state(project, base_env, command_runner)
        invoke_args = ["commit", "commit", "--dry-run", "--json"]
        invoked = command(invoke_args, "S-350.6")
        payload = _payload(invoked, kb_command(invoke_args, executable=kb))
        plan = _find_plan(payload)
        commits = plan.get("commits") if isinstance(plan, dict) else None
        expected_commit = next((item for item in commits if isinstance(item, dict)
                                and item.get("type") == "chore" and item.get("scope") == "e2e"
                                and item.get("message") == PLAN_MESSAGE), None) if isinstance(commits, list) else None
        if (invoked.returncode or payload.get("applied") is not False or not isinstance(plan, dict)
                or plan.get("metadata", {}).get("llmUsed") is not True
                or not isinstance(expected_commit, dict)):
            raise RuntimeError("S-350.6 installed candidate Commit handler did not return the deterministic dry-run plan")
        if _git_state(project, base_env, command_runner) != before:
            raise RuntimeError("S-350.6 candidate Commit dry-run changed the commit, index, or working tree")
        expected_files = state.get("source_files", {})
        actual_files = {path.relative_to(project).as_posix(): path.read_bytes()
                        for path in project.rglob("*") if path.is_file() and ".git" not in path.parts
                        and ".kb" not in path.parts}
        if actual_files != expected_files:
            raise RuntimeError("S-350.6 candidate Commit install or dry-run changed project source files")

    journey.step("install exact candidate Commit and invoke its handler", "commit-first-use", install_candidate,
                 cases=["S-350.6"], requires=("step:uninstall Commit and verify project command removal",))

    try:
        # All S-350 checks use this disposable registration; shared fixtures are untouched.
        pass
    finally:
        if state.get("registered") and state.get("project_id"):
            remove_args = ["project", "remove", str(state["project_id"]), "--yes", "--json"]
            removed = _run(kb_command(remove_args, executable=kb), cwd=project, env=base_env,
                           runner=command_runner, step_id="S-350.cleanup", timeout=120)
            if removed.returncode:
                raise RuntimeError("could not unregister the isolated S-350 project")
        temporary.cleanup()
