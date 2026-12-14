"""Collect real, redacted artifacts for the clean-install evidence pilot."""
from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import urllib.request
from pathlib import Path
from typing import Any, Iterable, Mapping

from dispatch_registry import RUNNERS, runner_installs_platform
from invocations import probe_harness_command, write_report_text
from redaction import redact_report_value, redact_text

_DIGEST = re.compile(r"^[0-9a-f]{64}$", re.IGNORECASE)
_FULL_COMMIT = re.compile(r"^[0-9a-f]{40}$", re.IGNORECASE)


def fetch_verified_release_candidate_identity(*, expected_source_commit: str,
                                              actual_source_commit: str,
                                              expected_release_index_sha256: str,
                                              download_base_url: str,
                                              opener=urllib.request.urlopen) -> dict[str, str]:
    """Fetch and verify the exact sealed index served to an installed Journey."""
    base_url = download_base_url.rstrip("/")
    if not base_url.startswith(("http://", "https://")):
        raise ValueError("release candidate download base URL must be HTTP or HTTPS")
    request = urllib.request.Request(
        f"{base_url}/journey-candidate/release-index.json",
        headers={"Accept": "application/json"},
    )
    try:
        with opener(request, timeout=10) as response:
            payload = response.read(8 * 1024 * 1024 + 1)
    except Exception as error:
        raise ValueError(f"release candidate index could not be fetched: {error}") from error
    if len(payload) > 8 * 1024 * 1024:
        raise ValueError("release candidate index exceeds the 8 MiB verification limit")
    return verify_release_candidate_identity(
        expected_source_commit=expected_source_commit,
        actual_source_commit=actual_source_commit,
        expected_release_index_sha256=expected_release_index_sha256,
        release_index_bytes=payload,
    )


def verify_release_candidate_identity(*, expected_source_commit: str, actual_source_commit: str,
                                      expected_release_index_sha256: str,
                                      release_index_bytes: bytes) -> dict[str, str]:
    """Verify the checked-out source and downloaded sealed index against the run input."""
    if not _FULL_COMMIT.fullmatch(expected_source_commit) or not _FULL_COMMIT.fullmatch(actual_source_commit):
        raise ValueError("release candidate source commit must be a full 40-character SHA")
    if actual_source_commit.casefold() != expected_source_commit.casefold():
        raise ValueError("release candidate source commit does not match the expected source commit")
    if not _DIGEST.fullmatch(expected_release_index_sha256):
        raise ValueError("expected release index identity must be a SHA-256 digest")
    if not isinstance(release_index_bytes, bytes) or not release_index_bytes:
        raise ValueError("release candidate release index is missing or empty")
    actual_index_digest = hashlib.sha256(release_index_bytes).hexdigest()
    if actual_index_digest.casefold() != expected_release_index_sha256.casefold():
        raise ValueError("release candidate release index does not match the expected release index")
    return {
        "sourceCommit": actual_source_commit.casefold(),
        "releaseIndexSha256": actual_index_digest,
    }


def bind_release_candidate_to_report(report: Mapping[str, Any],
                                     identity: Mapping[str, str], *, os_name: str,
                                     require_installed_receipt: bool = True) -> dict[str, Any]:
    """Attach verified candidate and host profile metadata without changing claim verdicts."""
    source_commit = identity.get("sourceCommit")
    index_digest = identity.get("releaseIndexSha256")
    source_tree = identity.get("sourceTree")
    inventory_digest = identity.get("inventorySha256")
    release_digest = identity.get("releaseDigest")
    if not isinstance(source_commit, str) or not _FULL_COMMIT.fullmatch(source_commit):
        raise ValueError("release candidate source commit identity is invalid")
    if not isinstance(index_digest, str) or not _DIGEST.fullmatch(index_digest):
        raise ValueError("release candidate release index identity is invalid")
    if not isinstance(source_tree, str) or not _FULL_COMMIT.fullmatch(source_tree):
        raise ValueError("release candidate source tree identity is invalid")
    if not isinstance(inventory_digest, str) or not _DIGEST.fullmatch(inventory_digest):
        raise ValueError("release candidate inventory identity is invalid")
    if not isinstance(release_digest, str) or not _DIGEST.fullmatch(release_digest):
        raise ValueError("release candidate sealed digest is invalid")
    normalized_os = os_name.casefold()
    if normalized_os not in {"linux", "darwin"}:
        raise ValueError("release candidate evidence supports only Linux and macOS")
    case_run = report.get("case_run")
    if not isinstance(case_run, Mapping):
        raise ValueError("Journey report has no case_run object for candidate evidence")

    result = dict(report)
    bound_case_run = dict(case_run)
    aligned = bound_case_run.get("sourceAlignedIndex")
    aligned_receipt = (isinstance(aligned, Mapping)
                       and aligned.get("releaseDigest") == bound_case_run.get("installedReleaseDigest")
                       and isinstance(aligned.get("indexSha256"), str)
                       and _DIGEST.fullmatch(aligned["indexSha256"]))
    if (require_installed_receipt
            and bound_case_run.get("installedReleaseDigest") != release_digest and not aligned_receipt):
        raise ValueError("Journey report is not bound to the installed candidate receipt")
    profile = case_run.get("profile")
    bound_profile = dict(profile) if isinstance(profile, Mapping) else {}
    bound_profile["os"] = normalized_os
    bound_case_run["profile"] = bound_profile
    bound_case_run["releaseCandidate"] = {
        "sourceCommit": source_commit.casefold(),
        "sourceTree": source_tree.casefold(),
        "releaseIndexSha256": index_digest.casefold(),
        "releaseDigest": release_digest.casefold(),
        "inventorySha256": inventory_digest.casefold(),
    }
    result["case_run"] = bound_case_run
    return result


def release_candidate_matrix_problems(
    reports: Iterable[Mapping[str, Any]], *, required_claims: Iterable[str],
    required_owner_sources: Mapping[str, Mapping[str, Mapping[str, list[str]]]] | None = None,
    expected_source_commit: str, expected_release_index_sha256: str,
    expected_source_tree: str, expected_release_digest: str, expected_inventory_sha256: str,
    required_os: Iterable[str] = ("linux", "darwin"),
) -> list[str]:
    """Fail closed unless required local Journey claims use one candidate on every OS."""
    problems: set[str] = set()
    if not _FULL_COMMIT.fullmatch(expected_source_commit):
        problems.add("expected source commit must be a full 40-character SHA")
    if not _DIGEST.fullmatch(expected_release_index_sha256):
        problems.add("expected release index identity must be a SHA-256 digest")
    if not _FULL_COMMIT.fullmatch(expected_source_tree):
        problems.add("expected source tree must be a full 40-character Git identity")
    for label, value in (("release digest", expected_release_digest),
                         ("inventory digest", expected_inventory_sha256)):
        if not _DIGEST.fullmatch(value):
            problems.add(f"expected candidate {label} must be a SHA-256 digest")
    claims = tuple(sorted(set(required_claims)))
    if not claims:
        problems.add("release candidate matrix has no required claims")
    if not isinstance(required_owner_sources, Mapping) or not required_owner_sources:
        problems.add("release candidate matrix has no independently resolved owner source plan")
    oses = tuple(sorted(set(value.casefold() for value in required_os)))
    if not oses or any(value not in {"linux", "darwin"} for value in oses):
        problems.add("release candidate matrix requires supported OS identities")

    observed_os: set[str] = set()
    verified_owner_rows: dict[tuple[str, str], list[Mapping[str, Any]]] = {}
    statuses: dict[tuple[str, str], set[str]] = {}
    for report_index, report in enumerate(reports, start=1):
        case_run = report.get("case_run") if isinstance(report, Mapping) else None
        if not isinstance(case_run, Mapping) or case_run.get("mode") != "local":
            continue

        report_label = f"local Journey report {report_index}"
        if report.get("schema") != "kb.service-journey/v1":
            problems.add(f"{report_label} has an unsupported Journey report schema")
            continue
        if report.get("status") != "PASS":
            problems.add(f"{report_label} did not complete with PASS")
            continue
        steps = report.get("steps")
        if not isinstance(steps, list) or any(
                not isinstance(step, Mapping)
                or step.get("status") not in {"PASS", "FAIL", "BLOCKED", "SKIPPED"}
                or step.get("status") in {"FAIL", "BLOCKED"}
                for step in steps):
            problems.add(f"{report_label} has malformed, unknown, or failing Journey steps")
            continue
        step_statuses: dict[str, list[str]] = {}
        for step in steps:
            if not isinstance(step, Mapping):
                continue
            case_ids = step.get("cases")
            if not isinstance(case_ids, list):
                continue
            for case_id in case_ids:
                if isinstance(case_id, str):
                    step_statuses.setdefault(case_id, []).append(str(step.get("status", "")))
        case_schema = case_run.get("schema")
        if case_schema not in {"kb.qa-case-run/v2", "kb.qa-case-run/v3"}:
            problems.add(f"{report_label} has an unsupported case-run schema")
            continue
        if not isinstance(case_run.get("runId"), str) or not case_run.get("runId"):
            problems.add(f"{report_label} has no case-run identity")
            continue
        runner_selector = case_run.get("runnerSelector")
        runner = RUNNERS.get(runner_selector) if isinstance(runner_selector, str) else None
        if runner is None or runner.mode != "local":
            problems.add(f"{report_label} is missing a registered local runner identity")
            continue
        profile = case_run.get("profile")
        os_name = profile.get("os") if isinstance(profile, Mapping) else None
        if not isinstance(os_name, str) or os_name.casefold() not in oses:
            problems.add(f"{report_label} is missing a supported OS profile")
            os_name = None
        else:
            os_name = os_name.casefold()
            observed_os.add(os_name)

        candidate = case_run.get("releaseCandidate")
        if not isinstance(candidate, Mapping):
            problems.add(f"{report_label} is missing candidate identity")
            continue
        source_commit = candidate.get("sourceCommit")
        source_tree = candidate.get("sourceTree")
        index_digest = candidate.get("releaseIndexSha256")
        release_digest = candidate.get("releaseDigest")
        artifact_inventory = candidate.get("inventorySha256")
        if not isinstance(source_commit, str) or not _FULL_COMMIT.fullmatch(source_commit):
            problems.add(f"{report_label} has an invalid candidate source commit")
            continue
        if not isinstance(index_digest, str) or not _DIGEST.fullmatch(index_digest):
            problems.add(f"{report_label} has an invalid release index digest")
            continue
        if not isinstance(source_tree, str) or not _FULL_COMMIT.fullmatch(source_tree):
            problems.add(f"{report_label} has an invalid candidate source tree")
            continue
        if not isinstance(release_digest, str) or not _DIGEST.fullmatch(release_digest):
            problems.add(f"{report_label} has an invalid installed release digest")
            continue
        if not isinstance(artifact_inventory, str) or not _DIGEST.fullmatch(artifact_inventory):
            problems.add(f"{report_label} has an invalid candidate inventory digest")
            continue
        if source_commit.casefold() != expected_source_commit.casefold():
            problems.add(f"{report_label} candidate source commit does not match the expected commit")
            continue
        if source_tree.casefold() != expected_source_tree.casefold():
            problems.add(f"{report_label} candidate source tree does not match the expected tree")
            continue
        if index_digest.casefold() != expected_release_index_sha256.casefold():
            problems.add(f"{report_label} candidate release index does not match the expected release index")
            continue
        if release_digest.casefold() != expected_release_digest.casefold():
            problems.add(f"{report_label} candidate sealed digest does not match the expected digest")
            continue
        candidate_id = case_run.get("candidateId")
        if (case_schema == "kb.qa-case-run/v3" and candidate_id is not None
                and candidate_id != f"sha256:{release_digest.casefold()}"):
            problems.add(f"{report_label} case-run candidateId does not match the installed release digest")
            continue
        if artifact_inventory.casefold() != expected_inventory_sha256.casefold():
            problems.add(f"{report_label} candidate inventory does not match the expected inventory")
            continue
        try:
            requires_installed_receipt = runner_installs_platform(runner_selector)
        except ValueError:
            problems.add(f"{report_label} is missing a registered local runner identity")
            continue
        installed_digest = case_run.get("installedReleaseDigest")
        aligned = case_run.get("sourceAlignedIndex")
        valid_aligned = (os_name == "darwin" and isinstance(aligned, Mapping)
                         and aligned.get("releaseDigest") == installed_digest
                         and isinstance(aligned.get("indexSha256"), str)
                         and _DIGEST.fullmatch(aligned["indexSha256"]))
        if (requires_installed_receipt and release_digest.casefold() != str(installed_digest).casefold()
                and not valid_aligned):
            problems.add(f"{report_label} installed receipt digest does not match candidate release digest")
            continue
        execution = report.get("execution")
        if (not isinstance(execution, Mapping) or type(execution.get("exitCode")) is not int
                or execution.get("exitCode") != 0
                or execution.get("runnerSelector") != runner_selector):
            problems.add(f"{report_label} has no successful matching runner execution record")
            continue
        if os_name == "darwin":
            native_execution = report.get("nativeExecution")
            if (not isinstance(native_execution, Mapping) or type(native_execution.get("exitCode")) is not int
                    or native_execution.get("exitCode") != 0
                    or native_execution.get("runnerSelector") != runner_selector
                    or not isinstance(native_execution.get("runId"), str)
                    or not native_execution.get("runId")):
                problems.add(f"{report_label} has no successful native runner execution record")
                continue
        if os_name is None:
            continue

        verified_owner_rows.setdefault((os_name, runner_selector), []).extend(steps)

        rows = case_run.get("claims")
        if not isinstance(rows, list):
            problems.add(f"{report_label} has no structured claim rows")
            continue
        for row in rows:
            if not isinstance(row, Mapping) or row.get("kind") != "journey":
                problems.add(f"{report_label} has a malformed or unsupported claim row")
                continue
            claim_id = row.get("claimId")
            if claim_id in claims:
                observed_steps = step_statuses.get(claim_id, [])
                if row.get("status") == "PASS" and (not observed_steps or any(
                        step_status != "PASS" for step_status in observed_steps)):
                    problems.add(f"{report_label} claim {claim_id} has no exclusively passing Journey step evidence")
                statuses.setdefault((os_name, claim_id), set()).add(str(row.get("status", "")))

    for os_name in oses:
        if os_name not in observed_os:
            problems.add(f"required release evidence is missing for OS {os_name}")
        for claim in claims:
            if statuses.get((os_name, claim)) != {"PASS"}:
                problems.add(f"required claim {claim} did not pass on OS {os_name}")
        for selector, owner_map in (required_owner_sources or {}).items():
            owner_report = {"case_run": {"runnerSelector": selector},
                            "steps": verified_owner_rows.get((os_name, selector), [])}
            problems.update(
                f"required owner runner {selector} on {os_name}: {problem}"
                for problem in selected_owner_evidence_problems(owner_report, {selector: owner_map}))
    return sorted(problems)


def selected_owner_evidence_problems(
    report: Mapping[str, Any],
    required_owner_sources: Mapping[str, Mapping[str, Mapping[str, list[str]]]],
) -> list[str]:
    """Require exact PASS rows for every source callsite in the checkout-resolved owner plan."""
    case_run = report.get("case_run")
    selector = case_run.get("runnerSelector") if isinstance(case_run, Mapping) else None
    owner_plan = required_owner_sources.get(selector, {}) if isinstance(selector, str) else {}
    steps = report.get("steps")
    if not isinstance(steps, list):
        return ["has no Journey steps for owner verification"]
    problems = []
    for owner, claims in owner_plan.items():
        for claim, sources in claims.items():
            if not isinstance(sources, list) or len(sources) != 1:
                problems.append(f"claim {claim} owner {owner} has no unique resolved declaration source")
                continue
            source, separator, line_text = sources[0].rpartition(":")
            if not separator or not line_text.isdigit():
                problems.append(f"claim {claim} owner {owner} has an invalid resolved declaration source")
                continue
            line = int(line_text)
            matches = [step for step in steps if isinstance(step, Mapping)
                       and step.get("name") == owner
                       and claim in step.get("cases", [])
                       and step.get("source") == source
                       and step.get("sourceLine") == line
                       and step.get("runnerSelector") == selector
                       and step.get("executionSurface")
                       in {"e2e/journey/runner.py", "e2e/journey/service_runner.py"}
                       and step.get("status") in {"PASS", "FAIL", "BLOCKED"}]
            if not matches:
                problems.append(f"claim {claim} has no executed row for owner {owner} at {sources[0]}")
            elif any(step.get("status") != "PASS" for step in matches):
                problems.append(f"claim {claim} owner {owner} did not PASS at {sources[0]}")
    return problems


def clean_install_evidence_profile() -> dict[str, str]:
    """Return the observed host, Node major, and installer surface."""
    profile = {"os": platform.system().lower(), "surface": "cli"}
    result = probe_harness_command(["node", "--version"], timeout=5)
    if result is not None:
        match = re.fullmatch(r"v?(\d+)\.\d+\.\d+", result.stdout.strip())
        if match:
            profile["runtime"] = f"node-{match.group(1)}"
    return profile


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(64 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _step_invocations(path: Path, claim_id: str) -> str | None:
    try:
        lines = path.read_bytes().decode("utf-8", errors="replace").splitlines()
    except OSError:
        return None
    selected = []
    for line in lines:
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            return None
        if not isinstance(record, dict):
            return None
        step_id = record.get("step_id")
        if isinstance(step_id, str) and claim_id in step_id.split(","):
            selected.append(json.dumps(record, ensure_ascii=False, separators=(",", ":")))
    return "\n".join(selected) + "\n" if selected else None


def _strip_jsonc(contents: str) -> str:
    output = []
    in_string = escaped = line_comment = block_comment = False
    index = 0
    while index < len(contents):
        char = contents[index]
        next_char = contents[index + 1] if index + 1 < len(contents) else ""
        if line_comment:
            if char in "\r\n":
                line_comment = False
                output.append(char)
            index += 1
            continue
        if block_comment:
            if char == "*" and next_char == "/":
                block_comment = False
                output.extend("  ")
                index += 2
            else:
                output.append("\n" if char == "\n" else " ")
                index += 1
            continue
        if in_string:
            output.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            index += 1
            continue
        if char == '"':
            in_string = True
            output.append(char)
            index += 1
        elif char == "/" and next_char == "/":
            line_comment = True
            output.extend("  ")
            index += 2
        elif char == "/" and next_char == "*":
            block_comment = True
            output.extend("  ")
            index += 2
        else:
            output.append(char)
            index += 1

    comment_free = "".join(output)
    output = []
    in_string = escaped = False
    for index, char in enumerate(comment_free):
        if in_string:
            output.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
            output.append(char)
        elif char == ",":
            next_index = index + 1
            while next_index < len(comment_free) and comment_free[next_index].isspace():
                next_index += 1
            if next_index >= len(comment_free) or comment_free[next_index] not in "]}":
                output.append(char)
        else:
            output.append(char)
    return "".join(output)


def _redacted_config(contents: str) -> str | None:
    try:
        value = json.loads(_strip_jsonc(contents))
    except json.JSONDecodeError:
        return None
    if not isinstance(value, dict):
        return None
    redacted = redact_report_value(value, os.environ)
    return redact_text(json.dumps(redacted, indent=2, ensure_ascii=False) + "\n", os.environ)


def capture_clean_install_artifacts(*, report_root: str | Path, run_id: str, claim_id: str,
                                   config_path: str | Path, installation_root: str | Path,
                                   invocation_log_path: str | Path) -> dict[str, str]:
    """Copy only the actual config and calls for the selected install claim."""
    captured: dict[str, str] = {}
    report_dir = Path(report_root)
    artifact_dir = report_dir / "qa-evidence" / hashlib.sha256(run_id.encode()).hexdigest()[:16]
    try:
        install_root = Path(installation_root).resolve(strict=True)
        source_config = Path(config_path)
        resolved_config = source_config.resolve(strict=True)
        if (resolved_config.is_relative_to(install_root)
                and resolved_config.is_file() and source_config.is_file()):
            contents = resolved_config.read_bytes().decode("utf-8", errors="replace")
            redacted_config = _redacted_config(contents)
            if redacted_config:
                target = artifact_dir / "redacted-platform-config.jsonc"
                write_report_text(target, redacted_config, env=os.environ)
                captured["configRef"] = target.relative_to(report_dir).as_posix()
                captured["configDigest"] = _sha256(target)
    except (OSError, RuntimeError, ValueError):
        pass

    try:
        log_contents = _step_invocations(Path(invocation_log_path), claim_id)
        if log_contents:
            target = artifact_dir / f"step-{claim_id}.log"
            write_report_text(target, log_contents, env=os.environ)
            captured["logRef"] = target.relative_to(report_dir).as_posix()
            captured["logDigest"] = _sha256(target)
    except (OSError, RuntimeError, ValueError):
        pass
    return captured


def apply_clean_install_case_evidence(case_run: Mapping[str, Any], steps: list[Mapping[str, Any]], *,
                                      claim_id: str,
                                      profile: Mapping[str, str], candidate_digest: str | None,
                                      candidate_verified: bool, artifacts: Mapping[str, str],
                                      evidence_run_id: str | None = None) -> dict[str, Any]:
    """Bind captured evidence to the recorded result without changing its status."""
    claims = case_run.get("claims")
    if not isinstance(claims, list) or not any(
        isinstance(claim, Mapping) and claim.get("claimId") == claim_id
        and claim.get("kind", "journey") == "journey" for claim in claims
    ):
        return dict(case_run)

    # Preserve runner metadata such as the requested selection. Rebuilding this
    # object from only the evidence fields turns a targeted attempt into a full
    # run when the scoreboard consumes its case_run record.
    result: dict[str, Any] = dict(case_run)
    result.update({
        "schema": "kb.qa-case-run/v3",
        "runId": evidence_run_id or (case_run.get("runId") if isinstance(case_run.get("runId"), str) else ""),
        "mode": case_run.get("mode") if case_run.get("mode") in {"local", "secured"} else "local",
        "claims": [dict(claim) for claim in claims if isinstance(claim, Mapping)],
    })
    provenance = next((step for step in steps if step.get("name") == "candidate provenance"), None)
    valid_candidate = (candidate_verified and isinstance(provenance, Mapping)
                       and provenance.get("status") == "PASS"
                       and isinstance(candidate_digest, str) and _DIGEST.fullmatch(candidate_digest))
    if valid_candidate:
        result["candidateId"] = f"sha256:{candidate_digest.lower()}"
    if profile and all(isinstance(key, str) and key and isinstance(value, str) and value for key, value in profile.items()):
        result["profile"] = dict(profile)

    claim = next(item for item in result["claims"] if item.get("claimId") == claim_id
                 and item.get("kind", "journey") == "journey")
    for key in ("configRef", "configDigest", "logRef", "logDigest"):
        value = artifacts.get(key)
        if isinstance(value, str) and value:
            claim[key] = value
    return result
