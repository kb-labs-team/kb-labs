"""Exercise a signed Registry package across the installed CLI and Studio."""
from __future__ import annotations

import json
import os
import tempfile
from contextlib import ExitStack
from pathlib import Path
from typing import Callable

from invocations import decode_ux_error_result, read_ux_cli_result, store_report_secret
from kb_invocation import kb_command
from marketplace_steps import (
    CommandRunner,
    _commit_project_fixture_entry,
    _installed_gateway_url,
    _json,
    _output,
    publish_registry_commit_fixture,
)
from studio_steps import (
    create_studio_environment,
    create_studio_member,
    playwright_case_passed,
    run_studio_browser_step,
)

COMMIT = "@kb-labs/commit"


def scenario_claims(case: int, steps: range | tuple[int, ...]) -> list[str]:
    return [f"S-{case:03d}.{step}" for step in steps]


def run_studio_marketplace_journey(*, mode: str, env: dict[str, str], main_project: Path,
                                   kb_bin: str, report: Path, restart: Callable[[], str],
                                   runner: CommandRunner) -> str | None:
    """Set up projects and publication, then prove two real surfaces around a restart."""
    home = Path(env["HOME"])
    fixture_env = {
        **env,
        "KB_GATEWAY_URL": _installed_gateway_url(env),
        "PATH": os.pathsep.join((str(Path(kb_bin).parent), env.get("PATH", os.defpath))),
    }

    def cli(project: Path, *args: str) -> dict:
        return _json(runner(kb_command(args, executable=kb_bin), cwd=project, env=fixture_env, timeout=120),
                     list(args))

    with tempfile.TemporaryDirectory(prefix="studio-marketplace-", dir=home) as temporary, ExitStack() as cleanup:
        root = Path(temporary).resolve()

        def register(name: str) -> tuple[Path, str]:
            project = root / name
            project.mkdir()
            git_init = ["git", "init", "-q", str(project)]
            _output(runner(git_init, cwd=project, env=fixture_env, timeout=30), git_init)
            # The Registry only derives a slug from a folder name (spaces become
            # hyphens). Set a display name explicitly because the browser
            # journey selects projects by the name shown in Studio.
            registered = cli(project, "project", "add", str(project), "--name", name, "--json").get("project")
            if not isinstance(registered, dict) or registered.get("path") != str(project):
                raise RuntimeError(f"project registration did not confirm the disposable path for {name}")
            project_id = registered.get("id")
            if not isinstance(project_id, str) or not project_id:
                raise RuntimeError(f"project registration did not return an ID for {name}")
            cleanup.callback(lambda: cli(main_project, "project", "remove", project_id, "--yes", "--json"))
            return project, project_id

        project_a, a_id = register("Marketplace Project A")
        project_b, b_id = register("Marketplace Project B")
        version, resolved = publish_registry_commit_fixture(project_a, fixture_env, runner)
        browser_env = create_studio_environment(
            fixture_env, mode=mode, project_id=a_id, project_name=project_a.name,
            project_root=str(project_a), kb_bin=kb_bin,
        )
        browser_env.update({
            "GATEWAY_URL": fixture_env["KB_GATEWAY_URL"],
            "KB_STUDIO_MARKETPLACE_JOURNEY": "1",
            "KB_STUDIO_MARKETPLACE_COMMIT_VERSION": version,
            "KB_STUDIO_PROJECT_B_ID": b_id,
            "KB_STUDIO_PROJECT_B_NAME": project_b.name,
        })
        if mode == "secured":
            email, password = create_studio_member(
                browser_env["GATEWAY_URL"], env["KB_JOURNEY_ADMIN_EMAIL"], env["KB_JOURNEY_ADMIN_PASSWORD"],
                email="journey-marketplace-member@example.test",
            )
            browser_env["KB_STUDIO_MEMBER_EMAIL"] = email
            store_report_secret(browser_env, "KB_STUDIO_MEMBER_PASSWORD", password, "Studio Marketplace member password")

        def browser_phase(phase: str, cases: list[str], grep: str) -> str | None:
            phase_report = root / f"{phase}.json"
            phase_env = {
                **browser_env,
                "KB_STUDIO_PLAYWRIGHT_JSON": str(phase_report),
                "KB_STUDIO_PLAYWRIGHT_OUTPUT_DIR": str(root / f"{phase}-results"),
            }
            passed, _, message = run_studio_browser_step([
                "/opt/kb-studio-playwright/node_modules/.bin/playwright", "test",
                "--config=/opt/kb-studio-playwright/playwright.config.mjs",
                "marketplace.spec.js", "--grep", grep,
            ], phase_env, report, mode, shell_passed=True, cases=cases, timeout=240,
                project_claims_to_report=False, step_name=f"Studio Marketplace {phase}")
            if not passed:
                return message
            missing = [case for case in cases if not playwright_case_passed(phase_report, case)]
            return f"Studio Marketplace {phase} did not prove {', '.join(missing)}" if missing else None

        phase_one_claims = scenario_claims(182, range(1, 9)) + scenario_claims(11, (7, 8))
        if failure := browser_phase("before-restart", phase_one_claims, r"@S-182\.[1-8](?!\d)"):
            return failure

        def verify_installed_pin(project: Path) -> None:
            result = cli(project, "marketplace", "plugins", "list", "--scope", "project", "--json")
            installed = result.get("entries")
            if (not isinstance(installed, list) or result.get("total") != len(installed)
                    or not any(isinstance(entry, dict)
                        and entry.get("id") == COMMIT and entry.get("version") == version
                        and entry.get("source") == "marketplace" and entry.get("scope") == "project"
                        and entry.get("signatureStatus") == "verified"
                        and entry.get("primaryKind") == "plugin" and isinstance(entry.get("provides"), list)
                        and entry.get("enabled") is True for entry in installed)):
                raise RuntimeError(f"CLI installed list did not show the enabled, verified Commit pin in {project.name}")
            lock = json.loads((project / ".kb" / "marketplace.lock").read_text(encoding="utf-8"))
            pin = _commit_project_fixture_entry(lock, version, marketplace_source="registry",
                                                signature_status="verified")
            if pin is None or pin["integrity"] != resolved.get("integrity"):
                raise RuntimeError(f"{project.name} did not pin the verified Registry version and integrity")

        def verify_catalog_and_pin() -> None:
            search = cli(project_a, "marketplace", "plugins", "search", "commit", "--json")
            catalog = search.get("entries")
            if (not isinstance(catalog, list) or search.get("total") != len(catalog)
                    or not any(isinstance(entry, dict)
                        and entry.get("id") == COMMIT and entry.get("version") == version
                        and entry.get("primaryKind") == "plugin" and isinstance(entry.get("provides"), list)
                        and entry.get("installable") is not False for entry in catalog)):
                raise RuntimeError("CLI search did not return the signed Commit version from the journey Registry")
            verify_installed_pin(project_a)

        no_matches = cli(project_a, "marketplace", "plugins", "search", "no-journey-plugin-by-this-name", "--json")
        if no_matches != {"entries": [], "total": 0}:
            return "CLI search of the journey Registry did not return the empty search result"
        invalid_query = runner(kb_command(["marketplace", "plugins", "search", "--json"], executable=kb_bin),
                               cwd=project_a, env=fixture_env, timeout=120)
        invalid_error = decode_ux_error_result(read_ux_cli_result(invalid_query))
        if (invalid_query.returncode != 2 or invalid_error.get("code") != "KB_RUNTIME_INPUT_INVALID"
                or invalid_error.get("message") != "Specify a search query"
                or invalid_error.get("hint") != "Usage: kb marketplace plugins search <query>"):
            return "CLI search without a query did not reject the request with its usage error"

        verify_catalog_and_pin()
        gateway = restart()
        fixture_env["KB_GATEWAY_URL"] = gateway
        browser_env.update({"GATEWAY_URL": gateway, "KB_GATEWAY_URL": gateway})
        verify_catalog_and_pin()

        result = cli(project_b, "marketplace", "install", f"{COMMIT}@{version}", "--json")
        installed = result.get("installed")
        if (result.get("scope") != "project" or not isinstance(installed, list)
                or not any(isinstance(entry, dict) and entry.get("id") == COMMIT
                           and entry.get("version") == version and entry.get("source") == "registry"
                           and entry.get("signatureStatus") == "verified" for entry in installed)):
            return "CLI did not install the verified Registry version in project B"
        phase_two_claims = scenario_claims(182, (10,)) + scenario_claims(11, (9,))
        if failure := browser_phase("after-restart", phase_two_claims, r"@S-182\.10|@S-011\.9"):
            return failure
        verify_installed_pin(project_b)
        return None
