#!/usr/bin/env python3
"""Compare the Journey claims selected from the pull request's changed paths."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import tarfile
import tempfile
from io import BytesIO
from collections import defaultdict
from fnmatch import fnmatchcase
from pathlib import Path
from typing import NamedTuple

from batch_summary import requested_selection, selected_owners_have_evidence, verify_run_commit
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
KB_RUNNER_FREEZE_POLICY = "scripts/ci/journey-kb-runner-freeze.json"
REACT_ROUTER_SECURITY_POLICY = "scripts/ci/journey-react-router-security.json"
CROSS_SPAWN_SECURITY_POLICY = "scripts/ci/journey-cross-spawn-security.json"
DEPENDENCY_COOLDOWN_TESTS_POLICY = "scripts/ci/journey-dependency-cooldown-tests.json"
POST_COOLDOWN_CROSS_SPAWN_SECURITY_POLICY = "scripts/ci/journey-cross-spawn-after-cooldown-security.json"
EXACT_SECURITY_POLICIES = {
    REACT_ROUTER_SECURITY_POLICY: "kb.journey-router-security/v1",
    CROSS_SPAWN_SECURITY_POLICY: "kb.journey-cross-spawn-security/v1",
    DEPENDENCY_COOLDOWN_TESTS_POLICY: "kb.journey-dependency-cooldown-tests/v1",
    POST_COOLDOWN_CROSS_SPAWN_SECURITY_POLICY: "kb.journey-cross-spawn-security/v1",
}
AUDIT_SEVERITY_ORDER = {"info": 0, "low": 1, "moderate": 2, "high": 3, "critical": 4}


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


def protected_kb_runner_freeze_policy_matches(policy_text: str, changed_paths: list[str],
                                             raw_diff: bytes) -> bool:
    try:
        policy = json.loads(policy_text)
    except (TypeError, json.JSONDecodeError):
        return False
    paths = policy.get("paths") if isinstance(policy, dict) else None
    digest = policy.get("rawDiffSha256") if isinstance(policy, dict) else None
    if (not isinstance(policy, dict) or set(policy) != {"schema", "rawDiffSha256", "paths"}
            or policy.get("schema") != "kb.journey-kb-runner-freeze/v1"
            or not isinstance(digest, str) or re.fullmatch(r"[0-9a-f]{64}", digest) is None
            or not isinstance(paths, list) or not paths
            or any(not isinstance(path, str) or not path for path in paths)
            or paths != sorted(set(paths))
            or changed_paths != paths):
        return False
    return hashlib.sha256(raw_diff).hexdigest() == digest


def is_kb_runner_freeze_diff(base_sha: str, candidate_sha: str,
                             repo_root: Path | None = None) -> bool:
    """Match only the raw diff fingerprint stored on the protected base."""
    root = repo_root or Path(__file__).resolve().parents[2]

    def git(*args: str):
        return run_harness_command(["git", "-C", str(root), *args], timeout=300)

    if (git("cat-file", "-e", f"{base_sha}^{{commit}}").returncode != 0
            or git("cat-file", "-e", f"{candidate_sha}^{{commit}}").returncode != 0):
        return False
    first_parent = git("rev-parse", f"{candidate_sha}^1")
    if first_parent.returncode != 0 or first_parent.stdout.strip() != base_sha:
        return False
    policy = git("show", f"{base_sha}:{KB_RUNNER_FREEZE_POLICY}")
    if policy.returncode != 0:
        return False
    try:
        with tempfile.TemporaryDirectory(prefix="kb-journey-freeze-diff-") as temporary:
            names_path = Path(temporary) / "names.bin"
            raw_diff_path = Path(temporary) / "raw-diff.bin"
            names = git("diff", "--name-only", "--no-renames", "-z",
                        f"--output={names_path}", base_sha, candidate_sha, "--")
            raw_diff = git("diff", "--raw", "--no-abbrev", "--no-renames", "-z",
                           f"--output={raw_diff_path}", base_sha, candidate_sha, "--")
            if names.returncode != 0 or raw_diff.returncode != 0:
                return False
            names_bytes = names_path.read_bytes()
            raw_diff_bytes = raw_diff_path.read_bytes()
        changed_paths = [path.decode("utf-8") for path in names_bytes.split(b"\0") if path]
        policy_text = policy.stdout
    except (OSError, UnicodeDecodeError):
        return False
    return protected_kb_runner_freeze_policy_matches(policy_text, changed_paths, raw_diff_bytes)


def protected_exact_security_policy_matches(policy_text: str, changed_paths: list[str],
                                            raw_diff: bytes, expected_schema: str | None = None) -> dict | None:
    try:
        policy = json.loads(policy_text)
    except (TypeError, json.JSONDecodeError):
        return None
    if isinstance(policy, dict) and policy.get("schema") == "kb.journey-dependency-cooldown-tests/v1":
        if (set(policy) != {"schema", "rawDiffSha256", "paths", "journeyClaims"}
                or (expected_schema is not None and policy.get("schema") != expected_schema)):
            return None
        digest, paths, claims = policy.get("rawDiffSha256"), policy.get("paths"), policy.get("journeyClaims")
        if (not isinstance(digest, str) or re.fullmatch(r"[0-9a-f]{64}", digest) is None
                or not isinstance(paths, list) or not paths
                or any(not isinstance(path, str) or not path for path in paths)
                or paths != sorted(set(paths)) or changed_paths != paths
                or not isinstance(claims, list) or not claims
                or any(not isinstance(claim, str) or not claim for claim in claims)
                or claims != sorted(set(claims))
                or hashlib.sha256(raw_diff).hexdigest() != digest):
            return None
        return policy
    if (not isinstance(policy, dict)
            or set(policy) != {"schema", "rawDiffSha256", "paths", "journeyClaims", "auditSnapshots",
                               "persistentAdvisories", "requiredAdvisories"}
            or policy.get("schema") not in {
                "kb.journey-router-security/v1",
                "kb.journey-cross-spawn-security/v1",
            }
            or (expected_schema is not None and policy.get("schema") != expected_schema)):
        return None
    digest, paths = policy.get("rawDiffSha256"), policy.get("paths")
    claims, advisories = policy.get("journeyClaims"), policy.get("requiredAdvisories")
    audit_snapshots = policy.get("auditSnapshots")
    persistent_advisories = policy.get("persistentAdvisories")
    if (not isinstance(digest, str) or re.fullmatch(r"[0-9a-f]{64}", digest) is None
            or not isinstance(paths, list) or not paths
            or any(not isinstance(path, str) or not path for path in paths)
            or paths != sorted(set(paths)) or changed_paths != paths
            or not isinstance(claims, list) or not claims
            or any(not isinstance(claim, str) or not claim for claim in claims)
            or claims != sorted(set(claims))
            or not isinstance(audit_snapshots, dict) or set(audit_snapshots) != {"base", "candidate"}
            or not isinstance(persistent_advisories, list) or not persistent_advisories
            or not isinstance(advisories, list) or not advisories):
        return None
    for snapshot in audit_snapshots.values():
        if (not isinstance(snapshot, dict) or set(snapshot) != {"totalDependencies"}
                or type(snapshot.get("totalDependencies")) is not int or snapshot["totalDependencies"] <= 0
                ):
            return None
    seen = set()
    for advisory in [*advisories, *persistent_advisories]:
        if (not isinstance(advisory, dict) or set(advisory) != {"ghsa", "module", "severity"}
                or not isinstance(advisory.get("ghsa"), str)
                or re.fullmatch(r"GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}", advisory["ghsa"]) is None
                or not isinstance(advisory.get("module"), str) or not advisory["module"]
                or not isinstance(advisory.get("severity"), str)
                or advisory["severity"] not in AUDIT_SEVERITY_ORDER):
            return None
        key = (advisory["ghsa"], advisory["module"])
        if key in seen:
            return None
        seen.add(key)
    if hashlib.sha256(raw_diff).hexdigest() != digest:
        return None
    return policy


def security_policy_for_diff(base_sha: str, candidate_sha: str,
                             repo_root: Path | None = None) -> dict | None:
    """Load a narrowly enumerated exact security exception only from the protected base SHA."""
    root = repo_root or Path(__file__).resolve().parents[2]

    def git(*args: str):
        return run_harness_command(["git", "-C", str(root), *args], timeout=300)

    if (git("cat-file", "-e", f"{base_sha}^{{commit}}").returncode != 0
            or git("cat-file", "-e", f"{candidate_sha}^{{commit}}").returncode != 0):
        return None
    first_parent = git("rev-parse", f"{candidate_sha}^1")
    if first_parent.returncode != 0 or first_parent.stdout.strip() != base_sha:
        return None
    try:
        with tempfile.TemporaryDirectory(prefix="kb-journey-router-diff-") as temporary:
            names_path = Path(temporary) / "names.bin"
            raw_diff_path = Path(temporary) / "raw-diff.bin"
            names = git("diff", "--name-only", "--no-renames", "-z",
                        f"--output={names_path}", base_sha, candidate_sha, "--")
            raw_diff = git("diff", "--raw", "--no-abbrev", "--no-renames", "-z",
                           f"--output={raw_diff_path}", base_sha, candidate_sha, "--")
            if names.returncode != 0 or raw_diff.returncode != 0:
                return None
            changed_paths = [path.decode("utf-8") for path in names_path.read_bytes().split(b"\0") if path]
            raw_diff_bytes = raw_diff_path.read_bytes()
    except (OSError, UnicodeDecodeError):
        return None
    for policy_path, expected_schema in EXACT_SECURITY_POLICIES.items():
        protected_policy = git("show", f"{base_sha}:{policy_path}")
        if protected_policy.returncode != 0:
            continue
        policy = protected_exact_security_policy_matches(
            protected_policy.stdout, changed_paths, raw_diff_bytes, expected_schema)
        if policy is not None:
            return policy
    return None


def security_policy_kind(policy: dict | None) -> str:
    if policy is None:
        return "none"
    if policy.get("schema") == "kb.journey-dependency-cooldown-tests/v1":
        return "dependency-cooldown-tests"
    return "paired-audit"


def dependency_cooldown_evidence_matches(path: Path | None, candidate_sha: str) -> bool:
    if path is None:
        return False
    try:
        evidence = read_json(path)
    except (OSError, ValueError, TypeError):
        return False
    return (isinstance(evidence, dict)
            and set(evidence) == {"schema", "candidateSha", "nodeTests", "pythonTests"}
            and evidence.get("schema") == "kb.journey-dependency-cooldown-evidence/v1"
            and evidence.get("candidateSha") == candidate_sha
            and evidence.get("nodeTests") == "PASS"
            and evidence.get("pythonTests") == "PASS")


# Keep the old helper name for downstream test utilities while the policy set is broadened.
react_router_security_policy_for_diff = security_policy_for_diff
protected_react_router_security_policy_matches = protected_exact_security_policy_matches


def normalized_pnpm_audit(report_text: str, exit_code: int) -> tuple[dict, dict] | None:
    try:
        report = json.loads(report_text)
    except (TypeError, json.JSONDecodeError):
        return None
    if not isinstance(report, dict) or set(report) != {"advisories", "metadata"}:
        return None
    advisories, metadata = report.get("advisories"), report.get("metadata")
    if not isinstance(advisories, dict) or not isinstance(metadata, dict):
        return None
    counts = metadata.get("vulnerabilities")
    if (not isinstance(counts, dict) or set(counts) != set(AUDIT_SEVERITY_ORDER)
            or any(type(counts[level]) is not int or counts[level] < 0 for level in AUDIT_SEVERITY_ORDER)):
        return None
    for key in ("dependencies", "devDependencies", "optionalDependencies", "totalDependencies"):
        if type(metadata.get(key)) is not int or metadata[key] < 0:
            return None
    parsed: dict[tuple[str, str], dict] = {}
    actual_counts = {level: 0 for level in AUDIT_SEVERITY_ORDER}
    for numeric_id, advisory in advisories.items():
        if not isinstance(numeric_id, str) or not numeric_id or not isinstance(advisory, dict):
            return None
        ghsa, module, severity = (advisory.get("github_advisory_id"), advisory.get("module_name"),
                                  advisory.get("severity"))
        if (not isinstance(ghsa, str)
                or re.fullmatch(r"GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}", ghsa) is None
                or not isinstance(module, str) or not module
                or not isinstance(severity, str) or severity not in AUDIT_SEVERITY_ORDER
                or not isinstance(advisory.get("title"), str) or not advisory["title"]
                or not isinstance(advisory.get("vulnerable_versions"), str)
                or not isinstance(advisory.get("patched_versions"), str)
                or not isinstance(advisory.get("url"), str) or not advisory["url"]):
            return None
        findings = advisory.get("findings")
        if not isinstance(findings, list) or not findings:
            return None
        exposures = set()
        for finding in findings:
            if not isinstance(finding, dict):
                return None
            version, paths = finding.get("version"), finding.get("paths")
            if (not isinstance(version, str) or not version
                    or not isinstance(paths, list) or not paths
                    or any(not isinstance(path, str) or not path for path in paths)):
                return None
            exposures.update((version, path) for path in paths)
        identity = ghsa, module
        previous = parsed.get(identity)
        if previous is not None and previous["severity"] != severity:
            return None
        if previous is None:
            parsed[identity] = {"severity": severity, "exposures": exposures}
            actual_counts[severity] += 1
        else:
            previous["exposures"].update(exposures)
    if counts != actual_counts:
        return None
    vulnerability_count = sum(counts.values())
    if exit_code not in (0, 1) or exit_code != (1 if vulnerability_count else 0):
        return None
    return parsed, {"vulnerabilities": counts, "totalDependencies": metadata["totalDependencies"]}


def compare_pnpm_audit_reports(base_text: str, candidate_text: str, base_exit: int,
                               candidate_exit: int, policy: dict) -> tuple[str, bool]:
    before = normalized_pnpm_audit(base_text, base_exit)
    after = normalized_pnpm_audit(candidate_text, candidate_exit)
    if before is None or after is None:
        return "Paired pnpm audit evidence is missing, incomplete, or inconsistent.", False
    before_advisories, before_counts = before
    after_advisories, after_counts = after
    issues = []
    if before_counts["totalDependencies"] != policy["auditSnapshots"]["base"]["totalDependencies"]:
        issues.append("base audit dependency total does not match the protected snapshot")
    if after_counts["totalDependencies"] != policy["auditSnapshots"]["candidate"]["totalDependencies"]:
        issues.append("candidate audit dependency total does not match the protected snapshot")
    for required in policy["requiredAdvisories"]:
        key = required["ghsa"], required["module"]
        existing = before_advisories.get(key)
        if existing is None or existing["severity"] != required["severity"]:
            issues.append(f"baseline lacks expected {required['ghsa']} ({required['module']}, {required['severity']})")
        if any(ghsa == required["ghsa"] for ghsa, _ in after_advisories):
            issues.append(f"candidate still reports {required['ghsa']}")
    for persistent in policy["persistentAdvisories"]:
        key = persistent["ghsa"], persistent["module"]
        before_finding, after_finding = before_advisories.get(key), after_advisories.get(key)
        if (before_finding is None or after_finding is None
                or before_finding["severity"] != persistent["severity"]
                or after_finding["severity"] != persistent["severity"]
                or before_finding["exposures"] != after_finding["exposures"]):
            issues.append(f"persistent audit anchor {persistent['ghsa']} changed or is missing")
    for key, finding in after_advisories.items():
        old = before_advisories.get(key)
        if old is None:
            issues.append(f"new advisory {key[0]} for {key[1]}")
            continue
        if AUDIT_SEVERITY_ORDER[finding["severity"]] > AUDIT_SEVERITY_ORDER[old["severity"]]:
            issues.append(f"severity worsened for {key[0]} ({key[1]})")
        new_exposures = finding["exposures"] - old["exposures"]
        if new_exposures:
            issues.append(f"new affected package paths for {key[0]} ({key[1]})")
    if issues:
        return "Paired pnpm audit comparison failed:\n" + "\n".join(f"- {issue}" for issue in issues), False
    removed = ", ".join(advisory["ghsa"] for advisory in policy["requiredAdvisories"])
    return (f"Verified paired pnpm audit: removed {removed}; no new or worsened advisories "
            f"(metadata counts {sum(before_counts['vulnerabilities'].values())} → "
            f"{sum(after_counts['vulnerabilities'].values())})."), True


def compare_protected_security_audits(directory: Path, base_sha: str,
                                      candidate_sha: str, policy: dict) -> tuple[str, bool]:
    reports, statuses = [], []
    for side, expected_sha in (("base", base_sha), ("candidate", candidate_sha)):
        try:
            report = (directory / f"{side}.json").read_text(encoding="utf-8")
            status_text = (directory / f"{side}.exit").read_text(encoding="ascii").strip()
            receipt = (directory / f"{side}.sha").read_text(encoding="ascii").strip()
            status = int(status_text)
        except (OSError, UnicodeError, ValueError):
            return "Paired pnpm audit evidence is missing or malformed.", False
        if receipt != expected_sha:
            return f"{side} pnpm audit receipt does not match the protected SHA.", False
        reports.append(report)
        statuses.append(status)
    return compare_pnpm_audit_reports(reports[0], reports[1], statuses[0], statuses[1], policy)


compare_protected_router_security_audits = compare_protected_security_audits


def read_json(path: Path) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{path}: expected an object")
    return data


def selected_outcomes(directory: Path, sha: str, mode: str,
                      claims: list[str]) -> SelectionEvidence:
    verify_run_commit(directory / "run.json", sha)
    metadata = read_json(directory / "batch-metadata.json")
    plan = read_json(directory / "selection-plan.json")
    if (metadata.get("mode") != mode or metadata.get("commit") != sha or metadata.get("failureReason")
            or metadata.get("requestedSelection") != claims or plan.get("selection") != claims):
        raise ValueError(f"{mode}: invalid or incomplete metadata for commit {sha}")
    selected = set(plan["steps"])
    if metadata["result"] == "NO_SELECTED_CLAIMS" and not selected and not plan["runners"]:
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
    if metadata["result"] == "FAIL" and all(row.status == "PASS" for results in measured.values()
                                            for row in results):
        raise ValueError(f"{mode}: runner failed outside the available results for commit {sha}")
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


def freeze_scoreboards(directory: Path, claims: list[str], catalog: Path) -> dict[str, dict] | None:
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
                if claim_id in claims:
                    if not isinstance(claim_id, str) or not isinstance(status, str):
                        return None
                    rows.append(json.dumps({
                        "report": path.name,
                        "claimId": claim_id,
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


def freeze_mode_pair_is_unchanged_pass(mode: str, base: SelectionEvidence,
                                       candidate: SelectionEvidence, claims: list[str],
                                       base_catalog: Path, candidate_catalog: Path) -> bool:
    before_raw = selected_raw_projection(base.directory, mode, base.plan)
    after_raw = selected_raw_projection(candidate.directory, mode, candidate.plan)
    if (base.plan != candidate.plan or base.measured != candidate.measured
            or base.indirect != candidate.indirect):
        return False
    if (base.plan.get("steps") != claims or candidate.plan.get("steps") != claims
            or before_raw is None or after_raw is None or before_raw != after_raw):
        return False
    if any(row.status != "PASS" for rows in base.measured.values() for row in rows):
        return False
    before_scoreboards = freeze_scoreboards(base.directory, claims, base_catalog)
    after_scoreboards = freeze_scoreboards(candidate.directory, claims, candidate_catalog)
    if before_scoreboards is None or after_scoreboards is None:
        return False
    if not container_lifecycle_is_complete(base.directory) or not container_lifecycle_is_complete(candidate.directory):
        return False
    try:
        before_metadata = read_json(base.directory / "batch-metadata.json")
        after_metadata = read_json(candidate.directory / "batch-metadata.json")
    except (OSError, ValueError, TypeError):
        return False
    return (base.plan.get("steps") and before_metadata.get("result") == after_metadata.get("result") == "PASS"
            and selected_owners_have_evidence(base.directory, mode)
            and selected_owners_have_evidence(candidate.directory, mode))


def check_pr(base: Path, candidate: Path, base_sha: str, candidate_sha: str, claims: list[str],
             security_audit_dir: Path | None = None,
             dependency_cooldown_evidence: Path | None = None) -> tuple[str, bool]:
    lines = ["## Journey baseline delta", "", f"- Base: `{base_sha}`", f"- Tested merge: `{candidate_sha}`",
             f"- Selected claims: {', '.join(claims)}", ""]
    improved, regressed, measured_claims = [], [], set()
    compared_modes: list[tuple[str, SelectionEvidence, SelectionEvidence]] = []
    workflow_child = read_json(CLAIM_MAP)["legacyWorkflowChild"]
    workflow_owner, workflow_claim = workflow_child["owner"], workflow_child["claim"]
    workflow_child_key = workflow_owner, workflow_claim
    for mode in MODES:
        try:
            baseline = selected_outcomes(base / mode, base_sha, mode, claims)
            proposed = selected_outcomes(candidate / mode, candidate_sha, mode, claims)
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
            elif legacy_s120_non_owner_recovered(mode, key, baseline, proposed):
                improved.append(label)
            elif (not multiple_blockers and {row.report for row in old} == {row.report for row in new}
                    and new_statuses == {"PASS"} and old_statuses & {"FAIL", "BLOCKED"}):
                improved.append(label)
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
                elif not workflow_child_recovered(mode, key, baseline, proposed):
                    old_statuses = ", ".join(sorted({row.status for row in before_indirect})) or "MISSING"
                    new_statuses = ", ".join(sorted({row.status for row in after_indirect})) or "MISSING"
                    regressed.append(f"{mode} / {workflow_claim} / indirect selected-step evidence: "
                                     f"{old_statuses} → {new_statuses}")
    unknown = set(claims) - measured_claims
    if unknown:
        regressed.append(f"Unverified claims: {', '.join(sorted(unknown))}")
    verified_protected_security = False
    security_policy = security_policy_for_diff(base_sha, candidate_sha)
    if security_policy is not None:
        if sorted(claims) != security_policy["journeyClaims"]:
            regressed.append("Protected security diff selected an unexpected Journey claim set.")
        elif security_policy_kind(security_policy) == "dependency-cooldown-tests":
            if security_audit_dir is not None:
                regressed.append("Dependency cooldown evidence cannot be substituted with audit output.")
            elif not dependency_cooldown_evidence_matches(dependency_cooldown_evidence, candidate_sha):
                regressed.append("Protected dependency cooldown diff is missing fixed candidate test evidence.")
            else:
                verified_protected_security = True
                lines.append("Verified fixed dependency cooldown tests on the exact candidate SHA.")
        elif security_audit_dir is None:
            regressed.append("Protected security diff is missing paired pnpm audit evidence.")
        else:
            security_report, verified_protected_security = compare_protected_security_audits(
                security_audit_dir, base_sha, candidate_sha, security_policy)
            lines.append(security_report)
            if not verified_protected_security:
                regressed.append("Protected security audit did not verify.")
    verified_neutral_freeze = False
    verified_neutral_security = False
    verified_neutral_cooldown = False
    if not improved and not regressed and len(compared_modes) == len(MODES):
        if is_kb_runner_freeze_diff(base_sha, candidate_sha) or verified_protected_security:
            with tempfile.TemporaryDirectory(prefix="kb-journey-freeze-catalog-") as temp_dir:
                root = Path(temp_dir)
                base_catalog = materialize_case_catalog(base_sha, root / "base")
                candidate_catalog = materialize_case_catalog(candidate_sha, root / "candidate")
                unchanged_passing_journey = (
                    base_catalog is not None and candidate_catalog is not None
                    and all(freeze_mode_pair_is_unchanged_pass(
                        mode, before, after, claims, base_catalog, candidate_catalog)
                        for mode, before, after in compared_modes)
                )
                if is_kb_runner_freeze_diff(base_sha, candidate_sha):
                    verified_neutral_freeze = unchanged_passing_journey
                if verified_protected_security:
                    if security_policy_kind(security_policy) == "dependency-cooldown-tests":
                        verified_neutral_cooldown = unchanged_passing_journey
                    else:
                        verified_neutral_security = unchanged_passing_journey
                    if not unchanged_passing_journey:
                        regressed.append("Protected exception requires complete, unchanged, passing Journey evidence in all four profiles.")
    for title, items in (("Recovered", improved), ("Regressed or unverified", regressed)):
        lines.extend([f"### {title}", *[f"- {item}" for item in (items or ["None"])], ""])
    if not improved:
        if verified_neutral_freeze:
            lines.append("Verified kb-runner freeze: complete Journey evidence is unchanged and passing.")
        elif verified_neutral_cooldown:
            lines.append("Verified protected dependency cooldown tests with complete, unchanged, passing Journey evidence.")
        elif verified_neutral_security:
            lines.append("Verified protected security improvement with complete Journey evidence and no regression.")
        else:
            lines.append("No demonstrated improvement.")
    return "\n".join(lines), (bool(improved) or verified_neutral_freeze or verified_neutral_security
                               or verified_neutral_cooldown) and not regressed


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
    check.add_argument("--security-audit-dir", type=Path)
    check.add_argument("--dependency-cooldown-evidence", type=Path)
    security_match = commands.add_parser("security-policy-match", aliases=["react-router-security-match"])
    security_match.add_argument("base_sha")
    security_match.add_argument("candidate_sha")
    security_kind = commands.add_parser("security-policy-kind")
    security_kind.add_argument("base_sha")
    security_kind.add_argument("candidate_sha")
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
    if args.command in {"security-policy-match", "react-router-security-match"}:
        print("true" if security_policy_for_diff(args.base_sha, args.candidate_sha) else "false")
        return 0
    if args.command == "security-policy-kind":
        print(security_policy_kind(security_policy_for_diff(args.base_sha, args.candidate_sha)))
        return 0
    summary, passed = check_pr(args.base, args.candidate, args.base_sha, args.candidate_sha,
                               requested_selection(args.claims), args.security_audit_dir,
                               args.dependency_cooldown_evidence)
    print_report_text(summary, flush=True)
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
