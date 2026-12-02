#!/usr/bin/env python3
"""Compare the Journey claims selected from the pull request's changed paths."""
from __future__ import annotations

import argparse
import json
import re
import tarfile
import tempfile
from io import BytesIO
from collections import defaultdict
from fnmatch import fnmatchcase
from pathlib import Path
from typing import NamedTuple

from batch_summary import (requested_selection, selected_owners_have_evidence,
                           verify_run_commit)
from dispatch_registry import RUNNERS
from invocations import print_report_text, run_harness_command
from scoreboard import (MODES, _service_message_for_comparison, build_scoreboard,
                        render_journey_summary, render_markdown)

# These smoke claims cover the corresponding installed product surfaces.
# The Journey selector adds their executable owners and prerequisites.
CLAIM_MAP = Path(__file__).resolve().parents[2] / "scripts/ci/journey-pr-claims.json"
PRODUCT_PREFIXES = ("adapters/", "cli/", "core/", "plugins/", "sdk/", "services/", "shared/",
                    "studio/", "tools/", "e2e/", ".kb/")
DOCKER_E2E_BOOTSTRAP = {
    "e2e/docker-compose.platform.yml",
    "e2e/docker-compose.oauth-ci.yml",
    "e2e/platform/entrypoint.sh",
}
NATIVE_INSTALLER_REPORT_FILES = {
    "e2e/journey/native-macos-install.mjs",
    "plugins/qa/tests/__tests__/cli/qa-coverage-show.cli.test.ts",
}
REPORT_PREFIXES = ("service-", "installer-case-", "platform-")
DEVKIT_TASKS = re.compile(r"^tasks:\n(?:^[ #][^\n]*\n|^\n)*", re.MULTILINE)
DEVKIT_COVERAGE_TASK = re.compile(r"^  test:coverage(?::go)?:\n(?:^ {4}[^\n]*\n|^\n)*", re.MULTILINE)


class Evidence(NamedTuple):
    report: str
    step: str
    status: str
    reason: str


class SelectionEvidence(NamedTuple):
    measured: dict[tuple[str, str], set[Evidence]]
    indirect: dict[str, set[Evidence]]
    plan: dict
    directory: Path


def plan_claims(paths: list[str]) -> list[str]:
    policy = read_json(CLAIM_MAP)
    claims = set()
    for path in paths:
        if path.endswith((".md", ".mdx")) or path in {"e2e/journey/scoreboard.py", "e2e/journey/pr_delta.py"}:
            continue
        # The old Playwright package is excluded from active suites by DevKit.
        if path.startswith(("tools/kb-devkit/", "e2e/tests/")) or path == "e2e/_global/ci.zone.json":
            continue
        if path in DOCKER_E2E_BOOTSTRAP or fnmatchcase(path, "e2e/journey/test_*.py"):
            continue
        # Native report contracts are exercised by the macOS matrix and QA tests.
        if path in NATIVE_INSTALLER_REPORT_FILES:
            continue
        scoped = {claim for scope in policy["scopes"] for claim in scope["claims"]
                  if any(fnmatchcase(path, pattern) for pattern in scope["paths"])}
        if not scoped and (path.startswith(PRODUCT_PREFIXES)
                           or path in {"package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "devkit.yaml"}):
            scoped.update(policy["crossCutting"])
        claims.update(scoped)
    return sorted(claims)


def without_devkit_coverage_tasks(config: str) -> str:
    # Strip only top-level task declarations. Build rules and coverage thresholds stay in scope.
    return DEVKIT_TASKS.sub(lambda section: DEVKIT_COVERAGE_TASK.sub("", section.group()), config)


def read_json(path: Path) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{path}: expected an object")
    return data


def selected_outcomes(directory: Path, sha: str, mode: str,
                      claims: list[str], baseline_sha: str | None = None) -> SelectionEvidence:
    verify_run_commit(directory / "run.json", sha)
    run = read_json(directory / "run.json")
    metadata = read_json(directory / "batch-metadata.json")
    plan = read_json(directory / "selection-plan.json")
    if (metadata.get("mode") != mode or metadata.get("commit") != sha or metadata.get("failureReason")
            or metadata.get("requestedSelection") != claims or plan.get("selection") != claims
            or baseline_sha is not None and (metadata.get("baseline") != baseline_sha
                                               or run.get("baseline") != baseline_sha)):
        raise ValueError(f"{mode}: invalid or incomplete metadata for commit {sha}")
    selected = set(plan["steps"])
    if (metadata["result"] == "NO_SELECTED_CLAIMS" and not selected and not plan["runners"]
            and not plan.get("selectedClaimOwners") and not plan.get("prerequisiteSteps")):
        return SelectionEvidence({}, {}, plan, directory)
    if metadata["result"] not in {"PASS", "FAIL"} or not selected or not selected <= set(claims) or not plan["runners"]:
        raise ValueError(f"{mode}: invalid selected Journey plan for commit {sha}")
    owners = plan["selectedClaimOwners"]
    obligations = {(name, claim) for name, ids in owners.items() for claim in ids}
    if {claim for _, claim in obligations} != selected:
        raise ValueError(f"{mode}: the selection plan omits a claim owner for commit {sha}")
    obligations.update((name, "") for name in plan["prerequisiteSteps"])
    measured = defaultdict(set)
    unnamed_claim_results = defaultdict(set)
    for path in sorted(directory.glob("*.json")):
        if not path.name.startswith(REPORT_PREFIXES):
            continue
        report = read_json(path)
        case_run = report.get("case_run", {})
        if case_run.get("mode") != mode:
            continue
        for row in report.get("steps", []):
            status, name = row.get("status"), row.get("name")
            if not name or status not in {"PASS", "FAIL", "BLOCKED"} or row.get("mode", mode) != mode:
                continue
            reason = "" if status == "PASS" else _service_message_for_comparison(row["message"])
            for claim in (*row.get("cases", []), ""):
                key = name, claim
                evidence = Evidence(path.name, name, status, reason)
                if key in obligations:
                    measured[key].add(evidence)
                elif claim in selected and row.get("capability") != "journey.selection":
                    unnamed_claim_results[claim].add(evidence)
    for key in obligations - measured.keys():
        _, claim = key
        results = unnamed_claim_results.get(claim, set())
        if (results and all(row.status == "BLOCKED" and row.reason for row in results)
                and sum(claim in ids for ids in owners.values()) == 1):
            measured[key].update(results)
    missing = obligations - measured.keys()
    if missing:
        label = ", ".join(f"{claim or 'prerequisite'} / {name}" for name, claim in sorted(missing))
        raise ValueError(f"{mode}: missing evidence for commit {sha}: {label}")
    all_pass = all(row.status == "PASS" for results in measured.values() for row in results)
    if metadata["result"] != ("PASS" if all_pass else "FAIL"):
        raise ValueError(f"{mode}: batch result disagrees with selected evidence for commit {sha}")
    return SelectionEvidence(dict(measured), dict(unnamed_claim_results), plan, directory)


def workflow_child_recovered(mode: str, key: tuple[str, str], before: SelectionEvidence,
                             after: SelectionEvidence) -> bool:
    # The nightly install invokes the Workflow child and saves its own
    # installer report separately from the child's service report.
    step, claim = key
    selector = f"service-{mode}:explore"
    runner = RUNNERS[selector]
    installer_report = f"installer-case-{mode}-{runner.front_door}-{runner.scenario}-{runner.variant}.json"
    owner_assignments = after.plan.get("selectedOwningStepsByRunner", {})
    assigned = {item for item, steps in owner_assignments.items() if claim in steps.get(step, [])}
    if assigned != {selector} or claim not in before.plan.get("owners", {}).get(selector, []):
        return False
    for other in set(before.plan["runners"]) | set(after.plan["runners"]):
        if other == selector:
            continue
        spec = RUNNERS[other]
        if (spec.mode, spec.front_door, spec.scenario, spec.variant) == (
                mode, runner.front_door, runner.scenario, runner.variant):
            return False

    blocked = before.measured.get((step, claim), set())
    child_block = {row for row in blocked if row.step == "workflow execution journey"}
    return (len(child_block) == 1
            and all(row.report == installer_report and row.status == "BLOCKED" and row.reason
                    and row.step in {"workflow execution journey", "workflow fixture lint"} for row in blocked)
            and after.indirect.get(claim, set()) == blocked - child_block
            and after.measured.get((step, claim)) == {Evidence(f"service-{mode}.json", step, "PASS", "")})


def workflow_fixture_lint_recovered(mode: str, owner: str, claim: str, before: SelectionEvidence,
                                   after: SelectionEvidence) -> bool:
    """Require the selected workflow fixture lint to recover without changing its owner."""
    selector = f"service-{mode}:explore"
    runner = RUNNERS.get(selector)
    if (mode not in MODES or not isinstance(owner, str) or not isinstance(claim, str) or runner is None
            or runner.mode != mode):
        return False
    installer_report = f"installer-case-{mode}-{runner.front_door}-{runner.scenario}-{runner.variant}.json"

    def owns_selected_claim(plan: dict) -> bool:
        selectors = plan.get("runners")
        if (not isinstance(selectors, list) or selector not in selectors
                or any(not isinstance(item, str) for item in selectors)):
            return False
        report_names = []
        for item in selectors:
            spec = RUNNERS.get(item)
            if spec is None or spec.mode != mode:
                return False
            report_names.append(f"installer-case-{mode}-{spec.front_door}-{spec.scenario}-{spec.variant}.json")
        assignments = plan.get("selectedOwningStepsByRunner", {})
        assigned = {item for item, steps in assignments.items()
                    if isinstance(steps, dict) and claim in steps.get(owner, [])}
        return (len(report_names) == len(set(report_names))
                and assigned == {selector}
                and plan.get("selectedClaimOwners", {}).get(owner) == [claim]
                and claim in plan.get("owners", {}).get(selector, [])
                and assignments.get(selector, {}).get(owner) == [claim])

    before_lint = before.indirect.get(claim, set())
    after_lint = after.indirect.get(claim, set())
    expected_owner = {Evidence(f"service-{mode}.json", owner, "PASS", "")}
    return (
        owns_selected_claim(before.plan)
        and owns_selected_claim(after.plan)
        and before_lint == {Evidence(
            installer_report, "workflow fixture lint", "BLOCKED",
            "blocked by state fixtures-installed: state probe has not run "
            "(last mutated by journey/state probe has not run (no case claim))",
        )}
        and after_lint == {Evidence(installer_report, "workflow fixture lint", "PASS", "")}
        and before.measured.get((owner, claim)) == expected_owner
        and after.measured.get((owner, claim)) == expected_owner
    )


def legacy_s120_non_owner_recovered(mode: str, key: tuple[str, str], before: SelectionEvidence,
                                    after: SelectionEvidence) -> bool:
    """Recognize the configured ownership migration without dropping owner evidence."""
    step, claim = key
    migration = read_json(CLAIM_MAP).get("legacyS120OwnershipMigration", {})
    if mode != migration.get("mode") or (step, claim) != (migration.get("step"), migration.get("claim")):
        return False

    owner = migration.get("owner")
    non_owner = migration.get("nonOwner")
    if not isinstance(owner, str) or not isinstance(non_owner, str):
        return False

    def report_name(selector: str) -> str | None:
        spec = RUNNERS.get(selector)
        if spec is None or spec.mode != mode:
            return None
        return f"installer-case-{mode}-{spec.front_door}-{spec.scenario}-{spec.variant}.json"

    owner_report = report_name(owner)
    non_owner_report = report_name(non_owner)
    if owner_report is None or non_owner_report is None or owner_report == non_owner_report:
        return False

    def unique_runner_reports(plan: dict) -> bool:
        selectors = plan.get("runners")
        if not isinstance(selectors, list):
            return False
        reports = [report_name(selector) for selector in selectors]
        return (all(isinstance(name, str) for name in reports)
                and len(reports) == len(set(reports))
                and reports.count(owner_report) == reports.count(non_owner_report) == 1)

    def selected_owners(plan: dict) -> set[str]:
        assignments = plan.get("selectedOwningStepsByRunner")
        if not isinstance(assignments, dict):
            return set()
        return {selector for selector, steps in assignments.items()
                if isinstance(steps, dict) and claim in steps.get(step, [])}

    def report_rows(directory: Path) -> list[tuple[str, str, str, str, tuple[str, ...]]] | None:
        found = []
        try:
            for path in sorted(directory.glob("*.json")):
                if not path.name.startswith(REPORT_PREFIXES):
                    continue
                report = read_json(path)
                if report.get("case_run", {}).get("mode") != mode:
                    continue
                rows = report.get("steps", [])
                if not isinstance(rows, list):
                    return None
                for row in rows:
                    if (isinstance(row, dict) and row.get("name") == step
                            and row.get("mode", mode) == mode
                            and claim in row.get("cases", [])):
                        cases = row.get("cases")
                        if not isinstance(cases, list) or any(not isinstance(item, str) for item in cases):
                            return None
                        found.append((path.name, row.get("status"), row.get("message", ""),
                                      row.get("stepId", ""), tuple(cases)))
        except (OSError, ValueError, TypeError):
            return None
        return found

    plans = (before.plan, after.plan)
    if any(not unique_runner_reports(plan) for plan in plans):
        return False
    if any(not {owner, non_owner}.issubset(set(plan.get("runners", []))) for plan in plans):
        return False
    if any(plan.get("selectedClaimOwners", {}).get(step) != [claim] for plan in plans):
        return False
    if any(selected_owners(plan) != {owner} for plan in plans):
        return False
    if any(claim not in plan.get("owners", {}).get(owner, [])
           or claim in plan.get("owners", {}).get(non_owner, []) for plan in plans):
        return False

    baseline_rows = report_rows(before.directory)
    candidate_rows = report_rows(after.directory)
    if baseline_rows is None or candidate_rows is None:
        return False
    mismatch = (f"registered for runner(s) {owner}; this execution used {non_owner}")
    expected_baseline = {
        (owner_report, "FAIL", "case:" + claim, (claim,)),
        (non_owner_report, "FAIL", "case:" + claim, (claim,)),
    }
    expected_candidate = {
        (owner_report, "PASS", "case:" + claim, (claim,)),
        (non_owner_report, "SKIPPED", "case:" + claim, (claim,)),
    }
    if {(name, status, step_id, cases) for name, status, _, step_id, cases in baseline_rows} != expected_baseline:
        return False
    if {(name, status, step_id, cases) for name, status, _, step_id, cases in candidate_rows} != expected_candidate:
        return False
    old_measured = before.measured.get((step, claim), set())
    if {(row.report, row.status) for row in old_measured} != {
            (owner_report, "FAIL"), (non_owner_report, "FAIL")}:
        return False
    baseline_non_owner = [row for row in baseline_rows if row[0] == non_owner_report]
    candidate_non_owner = [row for row in candidate_rows if row[0] == non_owner_report]
    owner_candidate = [row for row in candidate_rows if row[0] == owner_report]
    owner_baseline = [row for row in baseline_rows if row[0] == owner_report]
    return (len(baseline_non_owner) == len(candidate_non_owner) == 1
            and baseline_non_owner[0][2] == candidate_non_owner[0][2] == mismatch
            and len(owner_baseline) == len(owner_candidate) == 1
            and owner_baseline[0][1] == "FAIL" and owner_candidate[0][1] == "PASS"
            and after.measured.get((step, claim)) == {Evidence(owner_report, step, "PASS", "")})


def verify_scoreboards(directory: Path, claims: list[str], catalog: Path) -> dict[str, dict] | None:
    expected: dict[str, dict] = {}
    for mode in MODES:
        expected[f"case-scoreboard-{mode}"] = build_scoreboard(directory, catalog, [mode], claims)
    expected["case-scoreboard"] = build_scoreboard(directory, catalog, MODES, claims)
    try:
        for stem, scoreboard in expected.items():
            if read_json(directory / f"{stem}.json") != scoreboard:
                return None
            if (directory / f"{stem}.md").read_text(encoding="utf-8") != render_markdown(scoreboard):
                return None
        summary = (directory / "journey-summary.md").read_text(encoding="utf-8")
    except (OSError, UnicodeError, ValueError, TypeError):
        return None
    start = "<!-- kb-journey-scoreboard:start -->\n"
    end = "<!-- kb-journey-scoreboard:end -->"
    section = f"{start}{render_journey_summary(expected['case-scoreboard'])}{end}"
    if summary.count(start) != 1 or summary.count(end) != 1 or section not in summary:
        return None
    if any(scoreboard.get("selection") != claims for scoreboard in expected.values()):
        return None
    return expected


def materialize_case_catalog(sha: str, destination: Path, repo_root: Path | None = None) -> Path | None:
    root = repo_root or Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory(prefix="kb-journey-freeze-catalog-") as temporary:
        archive_path = Path(temporary) / "scenarios.tar"
        archived = run_harness_command(
            ["git", "-C", str(root), "archive", "--format=tar",
             f"--output={archive_path}", sha, "docs/qa/scenarios"], timeout=300)
        if archived.returncode != 0:
            return None
        try:
            archive_bytes = archive_path.read_bytes()
        except OSError:
            return None
    catalog = destination / "docs/qa/scenarios"
    try:
        with tarfile.open(fileobj=BytesIO(archive_bytes), mode="r:") as archive:
            for member in archive.getmembers():
                path = Path(member.name)
                allowed_prefix = ("docs", "qa", "scenarios")
                if (path.is_absolute() or ".." in path.parts
                        or path.parts != allowed_prefix[:len(path.parts)]
                        and path.parts[:3] != allowed_prefix
                        or not (member.isfile() or member.isdir())
                        or (len(path.parts) < 3 and not member.isdir())):
                    return None
                if len(path.parts) > 3 and path.parts[:3] != allowed_prefix:
                    return None
                output = destination / path
                if member.isdir():
                    output.mkdir(parents=True, exist_ok=True)
                    continue
                source = archive.extractfile(member)
                if source is None:
                    return None
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_bytes(source.read())
    except (OSError, tarfile.TarError):
        return None
    return catalog if catalog.is_dir() else None


def selected_raw_projection(directory: Path, mode: str, plan: dict) -> tuple | None:
    claims = set(plan.get("steps", []))
    owners = set(plan.get("selectedClaimOwners", {}))
    prerequisites = set(plan.get("prerequisiteSteps", []))
    rows = []
    try:
        for path in sorted(directory.glob("*.json")):
            if not path.name.startswith(REPORT_PREFIXES) or path.name.startswith("case-scoreboard"):
                continue
            report = read_json(path)
            case_run = report.get("case_run", {})
            if case_run.get("mode") != mode:
                continue
            claim_results = case_run.get("claims", [])
            if not isinstance(claim_results, list):
                return None
            for result in claim_results:
                if not isinstance(result, dict):
                    return None
                claim_id = result.get("claimId")
                status = result.get("status")
                kind = result.get("kind", "journey")
                if claim_id in claims:
                    if (not isinstance(claim_id, str) or not isinstance(status, str)
                            or kind not in {"journey", "e2e"}):
                        return None
                    rows.append(json.dumps({
                        "report": path.name,
                        "claimId": claim_id,
                        "kind": kind,
                        "status": status,
                        "evidence": "case_run.claims",
                    }, sort_keys=True, separators=(",", ":")))
            steps = report.get("steps", [])
            if not isinstance(steps, list):
                return None
            for row in steps:
                if not isinstance(row, dict):
                    return None
                name = row.get("name")
                row_claims = row.get("cases", [])
                step_id = row.get("stepId")
                capability = row.get("capability")
                row_mode = row.get("mode", mode)
                if (not isinstance(row_claims, list) or any(not isinstance(claim, str) for claim in row_claims)
                        or step_id is not None and not isinstance(step_id, str)
                        or capability is not None and not isinstance(capability, str)
                        or not isinstance(row_mode, str)):
                    return None
                selected = bool(set(row_claims) & claims) or name in owners | prerequisites
                if not selected:
                    continue
                status = row.get("status")
                if not isinstance(name, str) or not isinstance(status, str):
                    return None
                message = row.get("message", "")
                if not isinstance(message, str):
                    return None
                rows.append(json.dumps({
                    "report": path.name,
                    "stepId": step_id,
                    "name": name,
                    "status": status,
                    "mode": row_mode,
                    "capability": capability,
                    "cases": sorted(row_claims),
                    "message": "" if status == "PASS" else _service_message_for_comparison(message),
                }, sort_keys=True, separators=(",", ":")))
    except (OSError, ValueError, TypeError):
        return None
    return tuple(sorted(rows))


def container_lifecycle_is_complete(directory: Path) -> bool:
    try:
        verdict_text = (directory / "container-verdicts.txt").read_text(encoding="utf-8")
        outcomes = read_json(directory / "container-outcomes.json")
    except (OSError, UnicodeError, ValueError, TypeError):
        return False
    containers = outcomes.get("containers")
    if not isinstance(containers, list) or not containers or not verdict_text.strip():
        return False
    verdicts = [container.get("verdict") for container in containers
                if isinstance(container, dict) and isinstance(container.get("verdict"), str)
                and container.get("verdict")]
    if len(verdicts) != len(containers):
        return False
    return verdict_text == "\n".join(verdicts) + "\n"


def mode_pair_is_equivalent(mode: str, base: SelectionEvidence, candidate: SelectionEvidence,
                            claims: list[str], base_catalog: Path,
                            candidate_catalog: Path) -> bool:
    if (base.plan != candidate.plan or base.measured != candidate.measured
            or base.indirect != candidate.indirect):
        return False
    before_raw = selected_raw_projection(base.directory, mode, base.plan)
    after_raw = selected_raw_projection(candidate.directory, mode, candidate.plan)
    if before_raw is None or after_raw is None or before_raw != after_raw:
        return False
    if not base.plan.get("steps"):
        return (not candidate.plan.get("steps") and not before_raw
                and not base.indirect and not candidate.indirect)
    if base.plan.get("steps") != candidate.plan.get("steps"):
        return False
    if any(row.status not in {"PASS", "FAIL"} or row.status == "FAIL" and not row.reason
           for evidence in (base, candidate)
           for rows in evidence.measured.values() for row in rows):
        return False
    owner_map = base.plan.get("selectedClaimOwners", {})
    if any(row.status == "FAIL" and (not claim or claim not in owner_map.get(name, []))
           for evidence in (base, candidate)
           for (name, claim), rows in evidence.measured.items() for row in rows):
        return False
    if any(row.status != "PASS"
           for evidence in (base, candidate)
           for rows in evidence.indirect.values() for row in rows):
        return False
    before_scoreboards = verify_scoreboards(base.directory, claims, base_catalog)
    after_scoreboards = verify_scoreboards(candidate.directory, claims, candidate_catalog)
    if before_scoreboards is None or after_scoreboards is None:
        return False
    if (not container_lifecycle_is_complete(base.directory)
            or not container_lifecycle_is_complete(candidate.directory)):
        return False
    try:
        before_metadata = read_json(base.directory / "batch-metadata.json")
        after_metadata = read_json(candidate.directory / "batch-metadata.json")
    except (OSError, ValueError, TypeError):
        return False
    return (before_metadata.get("result") == after_metadata.get("result")
            and before_metadata.get("result") in {"PASS", "FAIL"}
            and selected_owner_evidence_is_complete(base, mode, allow_blocked_debt=True)
            and selected_owner_evidence_is_complete(candidate, mode, allow_blocked_debt=True))


def selected_owner_evidence_is_complete(evidence: SelectionEvidence, mode: str,
                                        allow_blocked_debt: bool = False,
                                        excluded_owner: tuple[str, str] | None = None) -> bool:
    if selected_owners_have_evidence(evidence.directory, mode):
        return True
    owners = evidence.plan.get("selectedClaimOwners")
    assignments = evidence.plan.get("selectedOwningStepsByRunner")
    runners = evidence.plan.get("runners")
    prerequisites = evidence.plan.get("prerequisiteSteps")
    if (not isinstance(owners, dict) or not isinstance(assignments, dict)
            or not isinstance(runners, list) or not isinstance(prerequisites, list)):
        return False

    def reports_for(selector: str) -> set[str] | None:
        runner = RUNNERS.get(selector)
        if runner is None or runner.mode != mode:
            return None
        reports = {f"installer-case-{mode}-{runner.front_door}-{runner.scenario}-{runner.variant}.json"}
        if runner.service_profile == "nightly":
            reports.add(f"service-{mode}.json")
        return reports

    obligations = [(name, claim) for name, claims in owners.items()
                   if isinstance(name, str) and isinstance(claims, list)
                   for claim in claims if isinstance(claim, str) and (name, claim) != excluded_owner]
    if not obligations and (excluded_owner is None or excluded_owner[0] not in owners
                            or excluded_owner[1] not in owners.get(excluded_owner[0], [])):
        return False
    for name, claim in obligations:
        selectors = [selector for selector, steps in assignments.items()
                     if isinstance(steps, dict) and claim in steps.get(name, [])]
        if not selectors:
            return False
        measured = evidence.measured.get((name, claim), set())
        if not measured:
            return False
        measured_statuses = {row.status for row in measured}
        if (len(measured_statuses) != 1 or not measured_statuses <= {"PASS", "FAIL", "BLOCKED"}
                or any(row.status != "PASS" and not row.reason for row in measured)
                or "BLOCKED" in measured_statuses and not allow_blocked_debt):
            return False
        expected_status = next(iter(measured_statuses))
        for selector in selectors:
            expected_reports = reports_for(selector)
            if expected_reports is None or selector not in runners:
                return False
            claim_statuses, step_statuses = set(), set()
            for report_name in expected_reports:
                try:
                    report = read_json(evidence.directory / report_name)
                except (OSError, ValueError, TypeError):
                    continue
                case_run = report.get("case_run", {})
                if case_run.get("mode") != mode:
                    continue
                for row in case_run.get("claims", []):
                    if (isinstance(row, dict) and row.get("claimId") == claim
                            and row.get("kind", "journey") == "journey"):
                        claim_statuses.add(row.get("status"))
                for row in report.get("steps", []):
                    if (isinstance(row, dict) and row.get("name") == name
                            and claim in row.get("cases", []) and row.get("mode", mode) == mode):
                        step_statuses.add(row.get("status"))
            if claim_statuses != {expected_status}:
                return False
            if step_statuses != {expected_status}:
                if not (expected_status == "BLOCKED" and allow_blocked_debt
                        and not step_statuses and len(selectors) == 1):
                    return False
    for name in prerequisites:
        rows = evidence.measured.get((name, ""), set())
        statuses = {row.status for row in rows}
        if (not rows or len(statuses) != 1 or not statuses <= {"PASS", "FAIL", "BLOCKED"}
                or any(row.status != "PASS" and not row.reason for row in rows)
                or "BLOCKED" in statuses and not allow_blocked_debt):
            return False
    return True


def mode_pair_has_complete_evidence(mode: str, base: SelectionEvidence,
                                    candidate: SelectionEvidence, claims: list[str],
                                    base_catalog: Path, candidate_catalog: Path,
                                    recovered: set[tuple[str, str, str]]) -> bool:
    if not base.plan.get("steps") and not candidate.plan.get("steps"):
        return (base.plan == candidate.plan
                and selected_raw_projection(base.directory, mode, base.plan) == ()
                and selected_raw_projection(candidate.directory, mode, candidate.plan) == ())
    for evidence in (base, candidate):
        if not evidence.plan.get("steps"):
            if (evidence.plan.get("runners") or evidence.plan.get("selectedClaimOwners")
                    or evidence.plan.get("prerequisiteSteps")):
                return False
            continue
        if verify_scoreboards(evidence.directory, claims, base_catalog if evidence is base
                              else candidate_catalog) is None:
            return False
        if not container_lifecycle_is_complete(evidence.directory):
            return False
    for (name, claim), rows in candidate.measured.items():
        if not claim and any(row.status != "PASS" for row in rows):
            return False
    for (name, claim), rows in base.measured.items():
        if not claim and any(row.status != "PASS" for row in rows):
            candidate_rows = candidate.measured.get((name, claim), set())
            if (not candidate_rows or any(row.status != "PASS" for row in candidate_rows)
                    or (mode, name, "") not in recovered):
                return False
    base_owners_complete = selected_owner_evidence_is_complete(base, mode, allow_blocked_debt=True)
    candidate_owners_complete = selected_owner_evidence_is_complete(candidate, mode, allow_blocked_debt=True)
    workflow_child = read_json(CLAIM_MAP)["legacyWorkflowChild"]
    workflow_recovery = workflow_child_recovered(
        mode, (workflow_child["owner"], workflow_child["claim"]), base, candidate)
    base_owners_complete = (base_owners_complete or workflow_recovery and selected_owner_evidence_is_complete(
        base, mode, allow_blocked_debt=True,
        excluded_owner=(workflow_child["owner"], workflow_child["claim"])))
    return candidate_owners_complete and base_owners_complete


def _selected_projection_rows(evidence: SelectionEvidence, mode: str) -> dict[tuple, dict] | None:
    projection = selected_raw_projection(evidence.directory, mode, evidence.plan)
    if projection is None:
        return None
    rows = {}
    for serialized in projection:
        try:
            row = json.loads(serialized)
        except (TypeError, json.JSONDecodeError):
            return None
        if row.get("evidence") == "case_run.claims":
            identity = ("claim", row.get("report"), row.get("claimId"), row.get("kind", "journey"))
        else:
            identity = ("step", row.get("report"), row.get("stepId"), row.get("name"),
                        row.get("mode"), row.get("capability"), tuple(row.get("cases", [])))
        if identity in rows:
            return None
        rows[identity] = row
    return rows


def mode_plan_change_is_safe(mode: str, base: SelectionEvidence, candidate: SelectionEvidence) -> bool:
    before, after = base.plan, candidate.plan
    if (before.get("selection") != after.get("selection")
            or before.get("steps") != after.get("steps")
            or before.get("selectedClaimOwners") != after.get("selectedClaimOwners")
            or not set(before.get("prerequisiteSteps", [])) <= set(after.get("prerequisiteSteps", []))
            or not set(before.get("runners", [])) <= set(after.get("runners", []))):
        return False
    def assignments(plan: dict) -> dict[tuple[str, str], set[str]] | None:
        source = plan.get("selectedOwningStepsByRunner")
        if not isinstance(source, dict):
            return None
        result: dict[tuple[str, str], set[str]] = defaultdict(set)
        for runner, steps in source.items():
            if not isinstance(runner, str) or not isinstance(steps, dict):
                return None
            for step, claims in steps.items():
                if not isinstance(step, str) or not isinstance(claims, list):
                    return None
                for claim in claims:
                    if not isinstance(claim, str):
                        return None
                    result[(step, claim)].add(runner)
        return dict(result)
    old_assignments, new_assignments = assignments(before), assignments(after)
    if new_assignments is None:
        return False
    if old_assignments is None:
        workflow = read_json(CLAIM_MAP)["legacyWorkflowChild"]
        key = workflow["owner"], workflow["claim"]
        return (workflow_child_recovered(mode, key, base, candidate)
                and len(new_assignments.get(key, set())) == 1
                and new_assignments.get(key, set()) <= set(after.get("runners", [])))
    for key in old_assignments.keys() | new_assignments.keys():
        if old_assignments.get(key, set()) != new_assignments.get(key, set()):
            if not legacy_s120_non_owner_recovered(mode, key, base, candidate):
                return False
    return True


def selected_raw_changes_are_safe(mode: str, base: SelectionEvidence, candidate: SelectionEvidence,
                                  recovered: set[tuple[str, str, str]],
                                  workflow_recovered: set[tuple[str, str]]) -> bool:
    before, after = _selected_projection_rows(base, mode), _selected_projection_rows(candidate, mode)
    if before is None or after is None:
        return False
    base_prerequisites = set(base.plan.get("prerequisiteSteps", []))
    candidate_prerequisites = set(candidate.plan.get("prerequisiteSteps", []))
    for identity in before.keys() | after.keys():
        old, new = before.get(identity), after.get(identity)
        if old == new:
            if old is not None and old.get("status") == "BLOCKED":
                cases = old.get("cases", [])
                if not any((mode, claim) in workflow_recovered
                           and old.get("name") == "workflow fixture lint" for claim in cases):
                    return False
            continue
        if old is None and new is not None:
            workflow = read_json(CLAIM_MAP)["legacyWorkflowChild"]
            if (identity[0] == "claim" and new.get("status") == "PASS"
                    and new.get("claimId") == workflow["claim"]
                    and new.get("kind", "journey") == "journey"
                    and new.get("report") == f"service-{mode}.json"
                    and (mode, workflow["owner"], workflow["claim"]) in recovered):
                continue
            if (identity[0] == "step" and new.get("status") == "PASS"
                    and any((mode, new.get("name"), claim) in recovered
                            for claim in new.get("cases", []))):
                continue
            if (identity[0] == "step" and new.get("status") == "PASS"
                    and new.get("name") in candidate_prerequisites - base_prerequisites
                    and not new.get("cases")):
                continue
            return False
        if new is None or old is None:
            workflow = read_json(CLAIM_MAP)["legacyWorkflowChild"]
            runner = RUNNERS.get(f"service-{mode}:explore")
            installer_report = (f"installer-case-{mode}-{runner.front_door}-{runner.scenario}-{runner.variant}.json"
                                if runner is not None else None)
            if (new is None and old is not None and identity[0] == "claim"
                    and old.get("claimId") == workflow["claim"]
                    and old.get("kind", "journey") == "journey"
                    and old.get("report") == installer_report
                    and old.get("status") in {"FAIL", "BLOCKED"}
                    and (mode, workflow["claim"]) in workflow_recovered):
                continue
            if (new is None and old is not None and identity[0] == "step"
                    and old.get("name") == "workflow execution journey"
                    and old.get("status") == "BLOCKED"
                    and any((mode, claim) in workflow_recovered for claim in old.get("cases", []))):
                continue
            if (new is None and old is not None and identity[0] == "step"
                    and old.get("capability") == "journey.selection"
                    and old.get("status") == "FAIL"):
                claim = old.get("cases", [None])[0] if len(old.get("cases", [])) == 1 else None
                owner_steps = [step for step, claims in base.plan.get("selectedClaimOwners", {}).items()
                               if claim in claims]
                if (claim and len(owner_steps) == 1
                        and old.get("name") == f"selected step never ran: {owner_steps[0]} (claim {claim})"
                        and (mode, owner_steps[0], claim) in recovered):
                    continue
            if (new is None and old is not None and identity[0] == "step"
                    and old.get("status") == "BLOCKED"):
                allowed_block_removal = False
                for claim in old.get("cases", []):
                    owner_steps = [step for step, claims in base.plan.get("selectedClaimOwners", {}).items()
                                   if claim in claims]
                    if len(owner_steps) != 1 or (mode, owner_steps[0], claim) not in recovered:
                        continue
                    old_owner = base.measured.get((owner_steps[0], claim), set())
                    new_owner = candidate.measured.get((owner_steps[0], claim), set())
                    if (len(old_owner) == 1 and all(row.status == "BLOCKED" for row in old_owner)
                            and new_owner and all(row.status == "PASS" for row in new_owner)
                            and next(iter(old_owner)).report == old.get("report")):
                        allowed_block_removal = True
                if allowed_block_removal:
                    continue
            return False
        old_status, new_status = old.get("status"), new.get("status")
        if (old_status in {"FAIL", "BLOCKED"} and new_status == "PASS"):
            if identity[0] == "claim":
                claim = old.get("claimId")
                owners = [step for step, claims in base.plan.get("selectedClaimOwners", {}).items()
                          if claim in claims]
                if any((mode, owner, claim) in recovered for owner in owners):
                    continue
            else:
                cases = old.get("cases", [])
                name = old.get("name")
                if (any((mode, name, claim) in recovered for claim in cases)
                        or (mode, name, "") in recovered and not cases):
                    continue
        if (old_status == "FAIL" and new_status == "SKIPPED" and identity[0] == "step"):
            cases = old.get("cases", [])
            if any(legacy_s120_non_owner_recovered(mode, (old.get("name"), claim), base, candidate)
                   for claim in cases):
                continue
        return False
    return True


def check_pr(base: Path, candidate: Path, base_sha: str, candidate_sha: str, claims: list[str],
             ) -> tuple[str, bool]:
    lines = ["## Journey baseline delta", "", f"- Base: `{base_sha}`", f"- Tested merge: `{candidate_sha}`",
             f"- Selected claims: {', '.join(claims)}", ""]
    improved, regressed, measured_claims = [], [], set()
    recovered: set[tuple[str, str, str]] = set()
    workflow_recovered: set[tuple[str, str]] = set()
    compared_modes: list[tuple[str, SelectionEvidence, SelectionEvidence]] = []
    workflow_child = read_json(CLAIM_MAP)["legacyWorkflowChild"]
    workflow_owner, workflow_claim = workflow_child["owner"], workflow_child["claim"]
    workflow_child_key = workflow_owner, workflow_claim
    for mode in MODES:
        try:
            baseline = selected_outcomes(base / mode, base_sha, mode, claims, base_sha)
            proposed = selected_outcomes(candidate / mode, candidate_sha, mode, claims, base_sha)
            before, after = baseline.measured, proposed.measured
        except (OSError, ValueError, KeyError, TypeError) as error:
            regressed.append(f"{mode}: {error}")
            continue
        compared_modes.append((mode, baseline, proposed))
        measured_claims.update(claim for _, claim in before.keys() & after.keys() if claim)
        for key in sorted(before.keys() | after.keys()):
            name, claim = key
            label = f"{mode} / {claim or 'prerequisite'} / {name}"
            old, new = before.get(key, set()), after.get(key, set())
            if old == new:
                continue
            old_statuses = {row.status for row in old}
            new_statuses = {row.status for row in new}
            if not claim and not old and new_statuses == {"PASS"}:
                continue
            # Multiple indirect blockers can demonstrate unchanged debt, not owner recovery.
            multiple_blockers = sum(row.step != name for row in old) > 1
            if key == workflow_child_key and workflow_child_recovered(mode, key, baseline, proposed):
                improved.append(label)
                recovered.add((mode, name, claim))
                workflow_recovered.add((mode, claim))
            elif legacy_s120_non_owner_recovered(mode, key, baseline, proposed):
                improved.append(label)
                recovered.add((mode, name, claim))
            elif (not multiple_blockers and {row.report for row in old} == {row.report for row in new}
                    and new_statuses == {"PASS"} and old_statuses & {"FAIL", "BLOCKED"}):
                improved.append(label)
                recovered.add((mode, name, claim))
            else:
                old_text = ", ".join(sorted(old_statuses)) or "MISSING"
                new_text = ", ".join(sorted(new_statuses)) or "MISSING"
                regressed.append(f"{label}: {old_text} → {new_text}")
        if (workflow_claim in baseline.indirect or workflow_claim in proposed.indirect):
            before_indirect = baseline.indirect.get(workflow_claim, set())
            after_indirect = proposed.indirect.get(workflow_claim, set())
            if before_indirect != after_indirect:
                key = (workflow_owner, workflow_claim)
                if workflow_fixture_lint_recovered(
                        mode, workflow_owner, workflow_claim, baseline, proposed):
                    improved.append(f"{mode} / {workflow_claim} / workflow fixture lint")
                    recovered.add((mode, "workflow fixture lint", workflow_claim))
                    workflow_recovered.add((mode, workflow_claim))
                elif not workflow_child_recovered(mode, key, baseline, proposed):
                    old_statuses = ", ".join(sorted({row.status for row in before_indirect})) or "MISSING"
                    new_statuses = ", ".join(sorted({row.status for row in after_indirect})) or "MISSING"
                    regressed.append(f"{mode} / {workflow_claim} / indirect selected-step evidence: "
                                     f"{old_statuses} → {new_statuses}")
    unknown = set(claims) - measured_claims
    if unknown:
        regressed.append(f"Unverified claims: {', '.join(sorted(unknown))}")
    covered_base = {claim for _mode, before, _after in compared_modes for claim in before.plan.get("steps", [])}
    covered_candidate = {claim for _mode, _before, after in compared_modes for claim in after.plan.get("steps", [])}
    if covered_base != set(claims) or covered_candidate != set(claims):
        regressed.append("The exact-SHA mode plans do not cover every requested claim.")
    verified_complete_pair = False
    equivalent_pair = False
    if len(compared_modes) == len(MODES):
        with tempfile.TemporaryDirectory(prefix="kb-journey-delta-catalog-") as temp_dir:
            root = Path(temp_dir)
            base_catalog = materialize_case_catalog(base_sha, root / "base")
            candidate_catalog = materialize_case_catalog(candidate_sha, root / "candidate")
            if base_catalog is None or candidate_catalog is None:
                regressed.append("Could not load both exact-SHA product case catalogs.")
            else:
                complete_by_mode = []
                equal_by_mode = []
                for mode, before, after in compared_modes:
                    if not mode_plan_change_is_safe(mode, before, after):
                        regressed.append(f"{mode}: selected claim ownership or prerequisites changed unexpectedly.")
                    if not selected_raw_changes_are_safe(mode, before, after, recovered,
                                                         workflow_recovered):
                        regressed.append(f"{mode}: selected raw evidence contains an unclassified change.")
                    complete_by_mode.append(mode_pair_has_complete_evidence(
                        mode, before, after, claims, base_catalog, candidate_catalog, recovered))
                    equal_by_mode.append(mode_pair_is_equivalent(
                        mode, before, after, claims, base_catalog, candidate_catalog))
                verified_complete_pair = all(complete_by_mode)
                equivalent_pair = all(equal_by_mode)
    if not verified_complete_pair:
        regressed.append("Selected owners, prerequisites, scoreboards, or container evidence is incomplete.")
    for title, items in (("Recovered", improved), ("Regressed or unverified", regressed)):
        lines.extend([f"### {title}", *[f"- {item}" for item in (items or ["None"])], ""])
    if not improved and equivalent_pair and verified_complete_pair:
        lines.append("Verified equivalent selected Journey evidence with no deterioration.")
    elif not improved:
        lines.append("No demonstrated improvement or complete equivalent evidence.")
    return "\n".join(lines), (bool(improved) or equivalent_pair) and verified_complete_pair and not regressed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    plan = commands.add_parser("plan")
    plan.add_argument("base")
    plan.add_argument("candidate")
    check = commands.add_parser("check")
    check.add_argument("base", type=Path)
    check.add_argument("candidate", type=Path)
    check.add_argument("base_sha")
    check.add_argument("candidate_sha")
    check.add_argument("claims")
    args = parser.parse_args()
    if args.command == "plan":
        result = run_harness_command(
            ["git", "diff", "--no-renames", "--name-only", "-z", args.base, args.candidate, "--"]
        )
        if result.returncode != 0:
            raise ValueError(f"Could not select changed paths: {result.stderr.strip()}")
        paths = result.stdout.split("\0")
        if "devkit.yaml" in paths:
            base_config = run_harness_command(["git", "show", f"{args.base}:devkit.yaml"])
            candidate_config = run_harness_command(["git", "show", f"{args.candidate}:devkit.yaml"])
            if (base_config.returncode == candidate_config.returncode == 0
                    and base_config.stdout != candidate_config.stdout
                    and without_devkit_coverage_tasks(base_config.stdout)
                    == without_devkit_coverage_tasks(candidate_config.stdout)):
                paths.remove("devkit.yaml")
        print(",".join(plan_claims(paths)))
        return 0
    summary, passed = check_pr(args.base, args.candidate, args.base_sha, args.candidate_sha,
                               requested_selection(args.claims))
    print_report_text(summary, flush=True)
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
