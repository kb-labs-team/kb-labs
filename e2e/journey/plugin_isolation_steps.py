from __future__ import annotations

from kb_invocation import kb_command

import json
import os
from pathlib import Path
import tempfile

from invocations import (decode_ux_success_result, invocation_context, read_ux_cli_result,
                         run_command, store_report_secret)
from installed_fixture import active_platform_root, inject_existing_version_fault, installed_fixture, saved_release_index
from service_steps import Journey


def run_project_plugin_availability_steps(journey: Journey, cli: str, project_a: Path,
                                         project_b: Path, env: dict[str, str], *, runner=run_command) -> None:
    """Check that each repository reports its other project's plugin as unavailable (S-197.5)."""
    def unavailable(project: Path, args: list[str], package: str, step_id: str,
                    command_env: dict[str, str]) -> str | None:
        with invocation_context(step_id=step_id):
            result = run_command(kb_command([ *args], executable=cli), cwd=project, env=command_env, runner=runner, timeout=180)
        if result.returncode == 0:
            return f"{package} command resolved from {project.name} although it is not installed in that project"
        output = "\n".join((result.stdout or "", result.stderr or ""))
        if package not in output or "marketplace install" not in output.lower():
            return f"{project.name} did not report {package} as unavailable with its install command"
        return None

    def check(command_env: dict[str, str]) -> str | None:
        failure = unavailable(
            project_a, ["review", "run", "--mode=heuristic", "--json"],
            "@kb-labs/review", "S-197.5", command_env,
        )
        if failure:
            return failure
        return unavailable(
            project_b, ["commit", "commit", "--dry-run", "--json"],
            "@kb-labs/commit", "S-197.5", command_env,
        )

    def check_in_isolated_platform() -> str | None:
        lock_file = project_a / ".kb" / "marketplace.lock"
        if lock_file.is_file():
            try:
                lock = json.loads(lock_file.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                lock = {}
            if isinstance(lock, dict) and isinstance(lock.get("plugins"), dict) and "@kb-labs/review" in lock["plugins"]:
                with invocation_context(step_id="S-197.5"):
                    removed = run_command(
                        kb_command(["marketplace", "uninstall", "@kb-labs/review", "--scope", "project", "--json"], executable=cli),
                        cwd=project_a, env=env, runner=runner, timeout=180,
                    )
                if removed.returncode != 0:
                    return f"could not uninstall @kb-labs/review from {project_a.name} before S-197.5: {(removed.stderr or removed.stdout).strip()}"
        platform_root = Path(env.get("KB_PLATFORM_ROOT", ""))
        if not platform_root.is_dir():
            return check(env)
        with tempfile.TemporaryDirectory(prefix="kb-project-plugin-scope-", dir=env.get("HOME")) as temp:
            fixture_root = Path(temp) / "platform"
            home = Path(env["HOME"])
            launcher = str(home / ".local/bin/kb-create")
            index = saved_release_index(home, env)
            installer_env = env.copy()
            if journey.mode == "secured":
                installer_secret = env.get("KB_JOURNEY_ADMIN_PASSWORD")
                if not installer_secret:
                    return "plugin isolation fixture install requires KB_JOURNEY_ADMIN_PASSWORD from the installed journey"
                store_report_secret(installer_env, "KB_JOURNEY_ADMIN_PASSWORD", installer_secret,
                                    "plugin isolation fixture install password")

            def install_command(args: list[str]):
                with invocation_context(step_id="S-197.5"):
                    return run_command(args, cwd=project_a, env=installer_env, runner=runner, timeout=1200)

            with installed_fixture(fixture_root, launcher=launcher, index=index,
                                   run_command=install_command, label="plugin isolation fixture"):
                def remove_commit_plugin(current: bytes) -> bytes:
                    lock = json.loads(current)
                    lock.get("plugins", {}).pop("@kb-labs/commit", None)
                    return (json.dumps(lock, indent=2) + "\n").encode()

                inject_existing_version_fault(fixture_root, "versionStatePaths.kb_marketplace_lock", remove_commit_plugin)
                isolated_env = {**env, "KB_PLATFORM_ROOT": str(active_platform_root(fixture_root))}
                return check(isolated_env)

    journey.step("reject cross-project plugin commands with install guidance", "plugins",
                 check_in_isolated_platform, cases=["S-197.5"])

    def review_project_b() -> str | None:
        fixture = project_b / "journey-review-fixture.ts"
        if fixture.exists():
            return "Project B already contains the review fixture path"
        installed_review = False
        try:
            with invocation_context(step_id="S-197.3"):
                install = run_command(
                    kb_command(["marketplace", "install", "@kb-labs/review", "--scope", "project", "--json"], executable=cli),
                    cwd=project_b, env=env, runner=runner, timeout=300,
                )
            if install.returncode != 0:
                return f"could not install @kb-labs/review in Project B: {(install.stderr or install.stdout).strip()}"
            installed_review = True
            fixture.write_text("Project B review fixture.\n", encoding="utf-8")
            staged = run_command(
                ["git", "-C", str(project_b), "add", "--", str(fixture)],
                cwd=project_b, env=env, runner=runner, timeout=30,
            )
            if staged.returncode != 0:
                return f"could not stage the Project B review fixture: {(staged.stderr or staged.stdout).strip()}"
            with invocation_context(step_id="S-197.3"):
                result = run_command(
                    kb_command([ "review", "run", "--mode=heuristic", "--json"], executable=cli),
                    cwd=project_b, env=env, runner=runner, timeout=180,
                )
            if result.returncode != 0:
                return f"heuristic Review failed in Project B: {(result.stderr or result.stdout).strip()}"
            try:
                payload = decode_ux_success_result(read_ux_cli_result(result))
            except ValueError as error:
                return f"heuristic Review returned an invalid UX result: {error}"
            result_data = payload
            if (not isinstance(result_data, dict)
                    or not isinstance(result_data.get("passed"), bool)
                    or not isinstance(result_data.get("summary"), str)
                    or not result_data.get("summary").strip()):
                return "heuristic Review did not return a valid AgentReviewReport payload"
            issues = result_data.get("issues")
            if not isinstance(issues, list):
                return "heuristic Review returned an invalid issues list"
            for issue in issues:
                file_path = issue.get("file") if isinstance(issue, dict) else None
                if isinstance(file_path, str) and Path(file_path).is_absolute():
                    if not Path(file_path).is_relative_to(project_b.resolve()):
                        return f"Review included a finding outside Project B: {file_path}"
            return None
        finally:
            run_command(
                ["git", "-C", str(project_b), "reset", "--", str(fixture)],
                cwd=project_b, env=env, runner=runner, timeout=30,
            )
            fixture.unlink(missing_ok=True)
            if installed_review:
                run_command(
                    kb_command(["marketplace", "uninstall", "@kb-labs/review", "--scope", "project", "--json"], executable=cli),
                    cwd=project_b, env=env, runner=runner, timeout=180,
                )

    journey.step("review changed files from Project B with the heuristic engine", "review",
                 review_project_b, cases=["S-197.3"])
