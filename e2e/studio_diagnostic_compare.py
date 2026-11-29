#!/usr/bin/env python3
"""Fail-closed comparison for two full Studio runs using one pinned harness image."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path, PurePosixPath
from typing import Any


PHASES = (
    "studio-empty-project",
    "studio-empty-plugin-attachments",
    "studio-empty-project-b-history",
    "studio-late-suite",
)
REQUIRED_CASES = {
    "studio-empty-project": {"S-120.1"},
    "studio-empty-plugin-attachments": {"S-046.1", "S-046.2", "S-046.3"},
    "studio-empty-project-b-history": {"S-021.5"},
    "studio-late-suite": {"S-122.1"},
}
ALLOWED_FILES = {
    "diagnostic-runner-images.tsv",
    "provenance.json",
    "product-manifest.json",
    "producer-proof.json",
    "studio-selection-plan.json",
}
CASE_ID = re.compile(r"S-\d+\.\d+")
STUDIO_OMISSION_REASON = "no executable Journey registration; external E2E source"
UUID = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b", re.I)
TIMESTAMP = re.compile(r"\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b")
ANT_MENU_ID = re.compile(r"\brc-menu-uuid-(\d+)-(\d+)\b")
NODE_PID = re.compile(r"\(node:\d+\)")
INVOCATION_LINE = re.compile(r"(invocations/calls\.jsonl:)\d+")


class EvidenceError(ValueError):
    pass


def read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise EvidenceError(f"invalid or missing evidence file: {path.name}") from error


def verify_side(root: Path, product_sha: str, harness_sha: str, image_id: str) -> tuple[dict, dict[str, dict]]:
    if not root.is_dir():
        raise EvidenceError("side artifact directory is missing")
    files = {path.name for path in root.iterdir() if path.is_file()}
    allowed = set(ALLOWED_FILES)
    for phase in PHASES:
        allowed.add(f"{phase}.playwright.json")
        allowed.add(f"{phase}.meta.json")
        allowed.add(f"{phase}.pre-proof.json")
        allowed.add(f"{phase}.post-proof.json")
    if files != allowed:
        missing = sorted(allowed - files)
        extra = sorted(files - allowed)
        raise EvidenceError(f"side artifact allowlist mismatch; missing={missing}; extra={extra}")
    provenance = read_json(root / "provenance.json")
    if (not isinstance(provenance, dict) or provenance.get("schema") != "kb.journey-studio-side/v1"
            or provenance.get("productSha") != product_sha or provenance.get("harnessSha") != harness_sha
            or provenance.get("runnerImageId") != image_id or provenance.get("actualRunnerImageId") != image_id
            or not isinstance(provenance.get("runExitCode"), int)
            or len(provenance.get("productArchiveSha256", "")) != 64
            or provenance.get("productArchiveFileCount", 0) < 1
            or not re.fullmatch(r"[0-9a-f]{64}", str(provenance.get("studioSelectionSha256", "")))):
        raise EvidenceError("side provenance does not match the requested product, harness, or image")
    product_manifest = read_json(root / "product-manifest.json")
    producer_proof = product_manifest.get("producerProof") if isinstance(product_manifest, dict) else None
    manifest_files = product_manifest.get("files") if isinstance(product_manifest, dict) else None
    downloaded_producer_proof = read_json(root / "producer-proof.json")
    if (not isinstance(product_manifest, dict)
            or product_manifest.get("schema") != "kb.journey-product-kit/v1"
            or product_manifest.get("productSha") != product_sha
            or not isinstance(manifest_files, dict)
            or product_manifest.get("candidateArchiveSha256") != provenance.get("productArchiveSha256")
            or not isinstance(producer_proof, dict)
            or producer_proof.get("schema") != "kb.journey-producer-proof/v1"
            or producer_proof.get("productSha") != product_sha
            or producer_proof.get("result") != "PASS"
            or producer_proof.get("scope") != "studio-diagnostic"
            or producer_proof.get("genericUnitSuite") != "SKIPPED_PARTIAL_BATCH"
            or producer_proof.get("candidateArchiveSha256") != provenance.get("productArchiveSha256")
            or not re.fullmatch(r"[0-9a-f]{64}", str(producer_proof.get("batchMetadataSha256", "")))
            or downloaded_producer_proof != producer_proof
            or provenance.get("productManifestSha256") != hashlib.sha256(
                (root / "product-manifest.json").read_bytes()).hexdigest()):
        raise EvidenceError("product file manifest does not match the declared side provenance")
    selection_plan = read_json(root / "studio-selection-plan.json")
    selection_owners = selection_plan.get("selectedClaimOwners") if isinstance(selection_plan, dict) else None
    runner_owners = selection_plan.get("owners") if isinstance(selection_plan, dict) else None
    if (not isinstance(selection_plan, dict)
            or not isinstance(selection_plan.get("selection"), list)
            or not selection_plan["selection"]
            or not all(isinstance(item, str) and item for item in selection_plan["selection"])
            or len(set(selection_plan["selection"])) != len(selection_plan["selection"])
            or not isinstance(selection_plan.get("runners"), list)
            or not selection_plan["runners"]
            or "service-local:explore" not in selection_plan["runners"]
            or not all(isinstance(item, str) and item for item in selection_plan["runners"])
            or len(set(selection_plan["runners"])) != len(selection_plan["runners"])
            or not isinstance(selection_plan.get("steps"), list) or not selection_plan["steps"]
            or not isinstance(selection_owners, dict)
            or not isinstance(runner_owners, dict)
            or set(runner_owners) != set(selection_plan.get("runners", []))):
        raise EvidenceError("pinned Studio claim selection plan is malformed")
    requested_claims = selection_plan.get("requestedClaims")
    selected_claims = selection_plan.get("selectedClaims")
    excluded_claims = selection_plan.get("excludedClaims")
    if (selection_plan.get("area") != "studio" or selection_plan.get("mode") != "local"
            or not isinstance(requested_claims, list)
            or not all(isinstance(item, str) and item for item in requested_claims)
            or requested_claims != sorted(set(requested_claims))
            or selected_claims != selection_plan["selection"]
            or not isinstance(excluded_claims, list)):
        raise EvidenceError("pinned Studio requested/selected claim metadata is malformed")
    excluded_ids = []
    for item in excluded_claims:
        if (not isinstance(item, dict) or item.get("reason") != STUDIO_OMISSION_REASON
                or not isinstance(item.get("stepId"), str) or not item["stepId"]
                or not isinstance(item.get("sources"), list) or not item["sources"]):
            raise EvidenceError("pinned Studio omission metadata is malformed")
        for source in item["sources"]:
            path = PurePosixPath(source) if isinstance(source, str) else PurePosixPath("/")
            if (not isinstance(source, str) or path.as_posix() != source or path.is_absolute()
                    or ".." in path.parts or "\\" in source or len(path.parts) < 3
                    or path.parts[0] != "e2e" or path.parts[1] in {"journey", "studio"}):
                raise EvidenceError("pinned Studio plan omits an internal or invalid source")
        excluded_ids.append(item["stepId"])
    if (excluded_ids != sorted(set(excluded_ids))
            or set(requested_claims) != set(selection_plan["selection"]) | set(excluded_ids)
            or set(selection_plan["selection"]).intersection(excluded_ids)):
        raise EvidenceError("pinned Studio claim partition is incomplete or overlaps")
    named_owner_claims = set()
    for name, claims in selection_owners.items():
        if (not isinstance(name, str) or not name or not isinstance(claims, list) or not claims
                or any(not isinstance(item, str) or not item for item in claims)):
            raise EvidenceError("pinned Studio claim owner map is malformed")
        named_owner_claims.update(claims)
    runner_owner_claims = set()
    for runner in selection_plan["runners"]:
        claims = runner_owners.get(runner)
        if (not isinstance(claims, list) or not claims
                or any(not isinstance(item, str) or not item for item in claims)):
            raise EvidenceError("pinned Studio runner ownership map is malformed")
        runner_owner_claims.update(claims)
    if (selection_plan["steps"] != selection_plan["selection"]
            or runner_owner_claims != set(selection_plan["selection"])
            or not named_owner_claims.issubset(set(selection_plan["selection"]))):
        raise EvidenceError("pinned Studio executable steps and runner owners differ from selected IDs")
    if provenance["studioSelectionSha256"] != hashlib.sha256(
            (root / "studio-selection-plan.json").read_bytes()).hexdigest():
        raise EvidenceError("pinned Studio selection plan digest mismatch")
    digests = provenance.get("evidenceDigests")
    expected_digests = files - {"provenance.json"}
    if not isinstance(digests, dict) or set(digests) != expected_digests:
        raise EvidenceError("side provenance omits a required evidence digest")
    for name in expected_digests:
        if digests[name] != hashlib.sha256((root / name).read_bytes()).hexdigest():
            raise EvidenceError(f"evidence digest mismatch for {name}")
    reports: dict[str, dict] = {}
    for phase in PHASES:
        report_name = f"{phase}.playwright.json"
        report_path = root / report_name
        meta = read_json(root / f"{phase}.meta.json")
        report = read_json(report_path)
        if (not isinstance(meta, dict) or meta.get("schema") != "kb.journey-studio-phase/v1"
                or meta.get("phase") != phase or meta.get("reportFile") != report_name
                or meta.get("status") not in {"PASS", "FAIL"}):
            raise EvidenceError(f"invalid phase metadata for {phase}")
        if not isinstance(report, dict) or not isinstance(report.get("suites"), list):
            raise EvidenceError(f"malformed Playwright report for {phase}")
        if report.get("errors"):
            raise EvidenceError(f"Playwright reported a global error in {phase}")
        stats = report.get("stats")
        if (not isinstance(stats, dict)
                or any(not isinstance(stats.get(key), int) or stats[key] < 0
                       for key in ("expected", "unexpected", "skipped", "flaky"))):
            raise EvidenceError(f"Playwright report has no executed tests in {phase}")
        inventory = collect_tests(report)
        if not inventory:
            raise EvidenceError(f"Playwright report has no test inventory in {phase}")
        if sum(stats[key] for key in ("expected", "unexpected", "skipped", "flaky")) != len(inventory):
            raise EvidenceError(f"Playwright aggregate stats do not match full test inventory in {phase}")
        observed_cases = set().union(*(item["caseIds"] for item in inventory.values()))
        if not REQUIRED_CASES[phase].issubset(observed_cases):
            raise EvidenceError(f"required Studio case IDs are missing from {phase}")
        for item in inventory.values():
            if set(item["caseIds"]) & REQUIRED_CASES[phase] and item["status"] == "skipped":
                raise EvidenceError(f"required Studio case was skipped in {phase}")
        host_proofs = {}
        for checkpoint in ("pre", "post"):
            proof = read_json(root / f"{phase}.{checkpoint}-proof.json")
            index_path = PurePosixPath(proof.get("sealedReleaseIndexPath", "")) if isinstance(proof, dict) else None
            if (not isinstance(proof, dict)
                    or proof.get("schema") != "kb.journey-studio-installed-product/v1"
                    or proof.get("phase") != phase or proof.get("checkpoint") != checkpoint
                    or proof.get("productSha") != product_sha
                    or proof.get("productArchiveSha256") != provenance.get("productArchiveSha256")
                    or not isinstance(proof.get("receiptId"), str) or not proof["receiptId"]
                    or not isinstance(proof.get("platformVersion"), str) or not proof["platformVersion"]
                    or not isinstance(proof.get("cliVersion"), str) or not proof["cliVersion"]
                    or proof.get("cliCommit") != product_sha
                    or proof.get("installedKbEntryPath") != "node_modules/@kb-labs/cli-bin/dist/bin.js"
                    or not isinstance(proof.get("installedKbPackageVersion"), str)
                    or not proof["installedKbPackageVersion"]
                    or not isinstance(index_path, PurePosixPath) or index_path.is_absolute()
                    or ".." in index_path.parts
                    or manifest_files.get(index_path.as_posix()) != proof.get("sealedReleaseIndexSha256")
                    or proof.get("releaseIndexSha256") != proof.get("sealedReleaseIndexSha256")
                    or not re.fullmatch(r"[0-9a-f]{64}", str(proof.get("releaseDigest", "")))
                    or not re.fullmatch(r"[0-9a-f]{64}", str(proof.get("installedReleaseIndexSha256", "")))
                    or not re.fullmatch(r"[0-9a-f]{64}", str(proof.get("receiptSha256", "")))
                    or any(not re.fullmatch(r"[0-9a-f]{64}", str(proof.get(key, ""))) for key in
                           ("launcherSha256", "installedKbShimSha256", "installedKbLinkSha256",
                            "installedKbEntrySha256"))):
                raise EvidenceError(f"installed host proof is invalid for {phase} {checkpoint}")
            host_proofs[checkpoint] = proof
        before = host_proofs["pre"]
        after = host_proofs["post"]
        stable_fields = ("productSha", "productArchiveSha256", "releaseDigest", "sealedReleaseIndexPath",
                         "sealedReleaseIndexSha256", "installedReleaseIndexSha256", "receiptSha256",
                         "receiptId", "platformVersion", "launcherSha256", "installedKbShimSha256",
                         "installedKbLinkSha256",
                         "installedKbEntrySha256", "installedKbEntryPath", "installedKbPackageVersion",
                         "cliVersion", "cliCommit")
        if any(before[field] != after[field] for field in stable_fields):
            raise EvidenceError(f"installed host or CLI identity changed during Studio phase {phase}")
        reports[phase] = {"meta": meta, "tests": inventory, "stats": stats,
                          "installedHost": {field: before[field] for field in stable_fields}}
    image_rows = (root / "diagnostic-runner-images.tsv").read_text(encoding="utf-8").splitlines()
    observed_runners = []
    for row in image_rows:
        fields = row.split("\t")
        if len(fields) != 2 or fields[1] != image_id:
            raise EvidenceError("observed runner container image does not match the producer image")
        observed_runners.append(fields[0])
    if observed_runners != selection_plan["runners"]:
        raise EvidenceError("observed runner rows do not match the pinned Studio selection plan")
    reports["selectionSha256"] = provenance["studioSelectionSha256"]
    return provenance, reports


def normalize_error(value: object) -> str:
    if not isinstance(value, str):
        return ""
    text = UUID.sub("<uuid>", value)
    text = TIMESTAMP.sub("<timestamp>", text)
    text = ANT_MENU_ID.sub(r"rc-menu-uuid-<id>-\2", text)
    text = NODE_PID.sub("(node:<pid>)", text)
    text = INVOCATION_LINE.sub(r"\1<line>", text)
    text = re.sub(r"/tmp/[^\s:]+", "<temporary-path>", text)
    return " ".join(text.split())


def collect_tests(report: dict) -> dict[str, dict]:
    results: dict[str, dict] = {}
    def visit(suites: list, ancestry: tuple[str, ...] = ()) -> None:
        for suite in suites:
            if not isinstance(suite, dict):
                raise EvidenceError("Playwright suite entry is malformed")
            next_ancestry = ancestry + ((suite.get("title") or ""),)
            specs = suite.get("specs", [])
            if not isinstance(specs, list):
                raise EvidenceError("Playwright suite specs are malformed")
            for spec in specs:
                if (not isinstance(spec, dict) or not isinstance(spec.get("tests"), list)
                        or not isinstance(spec.get("id"), str) or not spec["id"]
                        or not isinstance(spec.get("file"), str) or not isinstance(spec.get("line"), int)):
                    raise EvidenceError("Playwright spec is malformed")
                spec_title = spec.get("title")
                tags = spec.get("tags", [])
                if not isinstance(spec_title, str) or not isinstance(tags, list):
                    raise EvidenceError("Playwright spec identity or tags are malformed")
                case_ids = set(CASE_ID.findall(" ".join((spec_title, *[str(tag) for tag in tags]))))
                for test in spec["tests"]:
                    if (not isinstance(test, dict) or not isinstance(test.get("results"), list)
                            or not isinstance(test.get("projectId"), str)
                            or not isinstance(test.get("projectName"), str)):
                        raise EvidenceError("Playwright test result is malformed")
                    key = json.dumps([spec["file"], spec["line"], spec["id"],
                                      test["projectId"], test["projectName"]], separators=(",", ":"))
                    if key in results:
                        raise EvidenceError("duplicate stable test identity in Playwright report")
                    attempts = test["results"]
                    expected = test.get("expectedStatus")
                    status = test.get("status")
                    if expected not in {"passed", "failed", "skipped", "timedOut", "interrupted"}:
                        raise EvidenceError("Playwright test omitted expected status")
                    if status not in {"expected", "unexpected", "flaky", "skipped"}:
                        raise EvidenceError("Playwright outcome status is malformed")
                    if status == "flaky":
                        raise EvidenceError("flaky Playwright outcome is unverified")
                    if status == "skipped":
                        if (expected != "skipped"
                                or any(not isinstance(attempt, dict) or attempt.get("status") != "skipped"
                                       for attempt in attempts)):
                            raise EvidenceError("Playwright skipped outcome is inconsistent")
                    elif not attempts:
                        raise EvidenceError("Playwright test has no attempt result")
                    normalized_attempts = []
                    for attempt in attempts:
                        if (not isinstance(attempt, dict) or attempt.get("status") not in
                                {"passed", "failed", "skipped", "timedOut", "interrupted"}
                                or not isinstance(attempt.get("retry"), int)):
                            raise EvidenceError("Playwright attempt status is malformed")
                        if attempt["status"] in {"timedOut", "interrupted"}:
                            raise EvidenceError("timed out or interrupted Playwright attempt is unverified")
                        messages = []
                        for error in attempt.get("errors", []):
                            if isinstance(error, dict) and isinstance(error.get("message"), str):
                                messages.append(normalize_error(error["message"]))
                        normalized_attempts.append({
                            "retry": attempt["retry"],
                            "status": attempt["status"],
                            "errorFingerprints": sorted(hashlib.sha256(message.encode()).hexdigest()
                                                         for message in messages),
                        })
                    expected_attempt = {"passed": "passed", "failed": "failed",
                                        "timedOut": "timedOut", "interrupted": "interrupted"}.get(expected)
                    if status == "expected" and normalized_attempts[-1]["status"] != expected_attempt:
                        raise EvidenceError("expected Playwright outcome does not match its expected final status")
                    if status == "unexpected" and normalized_attempts[-1]["status"] == expected_attempt:
                        raise EvidenceError("unexpected Playwright outcome matches its expected final status")
                    results[key] = {
                        "caseIds": sorted(case_ids),
                        "expectedStatus": expected,
                        "status": status,
                        "attempts": normalized_attempts,
                    }
            nested = suite.get("suites", [])
            if not isinstance(nested, list):
                raise EvidenceError("nested Playwright suites are malformed")
            visit(nested, next_ancestry)
    visit(report["suites"])
    return results


def normalize_phase_message(value: object) -> str:
    text = normalize_error(value)
    return re.sub(r"\(\d+(?:\.\d+)?m\)(?=; invocation evidence:)", "(<duration>)", text)


def same_playwright_exit_summary(base_message: object, candidate_message: object) -> bool:
    base_match = re.match(r"^Playwright exited (\d+)\b", str(base_message or ""))
    candidate_match = re.match(r"^Playwright exited (\d+)\b", str(candidate_message or ""))
    return bool(base_match and candidate_match and base_match.group(1) == candidate_match.group(1))


def compare(base: dict[str, dict], candidate: dict[str, dict]) -> dict:
    if base.get("selectionSha256") != candidate.get("selectionSha256"):
        raise EvidenceError("base and candidate Studio claim selections differ")
    deltas = []
    persistent_failures = []
    persistent_phase_failures = []
    changed_test_phases = set()
    for phase in PHASES:
        base_tests = base[phase]["tests"]
        candidate_tests = candidate[phase]["tests"]
        if set(base_tests) != set(candidate_tests):
            raise EvidenceError(f"test inventory differs in {phase}")
        for identity in sorted(base_tests):
            old = base_tests[identity]
            new = candidate_tests[identity]
            if old["caseIds"] != new["caseIds"] or old["expectedStatus"] != new["expectedStatus"]:
                raise EvidenceError(f"test contract differs in {phase}")
            category = "unchanged"
            if old["status"] != new["status"]:
                if new["status"] == "unexpected":
                    category = "regression"
                elif old["status"] == "unexpected" and new["status"] == "expected":
                    category = "improvement"
                else:
                    category = "status-change"
            elif old["attempts"] != new["attempts"] and new["status"] != "expected":
                category = "failure-reason-change"
            if new["status"] == "unexpected" and category == "unchanged":
                persistent_failures.append(identity)
            if category != "unchanged":
                deltas.append({"phase": phase, "identity": json.loads(identity), "change": category,
                               "base": old, "candidate": new})
                changed_test_phases.add(phase)
        base_verdict = base[phase]["meta"]["status"]
        candidate_verdict = candidate[phase]["meta"]["status"]
        if base_verdict != candidate_verdict:
            change = "phase-verdict-change"
            if candidate_verdict == "FAIL":
                change = "regression"
            elif base_verdict == "FAIL" and candidate_verdict == "PASS":
                change = "improvement"
            deltas.append({"phase": phase, "change": "phase-verdict-change",
                           "base": {"status": base_verdict}, "candidate": {"status": candidate_verdict}})
            deltas[-1]["change"] = change
        elif base_verdict == "FAIL" and not (
                phase in changed_test_phases and same_playwright_exit_summary(
                    base[phase]["meta"].get("message"), candidate[phase]["meta"].get("message")
                )
            ) and hashlib.sha256(
                normalize_phase_message(base[phase]["meta"].get("message", "")).encode()).hexdigest() != hashlib.sha256(
                normalize_phase_message(candidate[phase]["meta"].get("message", "")).encode()).hexdigest():
            deltas.append({"phase": phase, "change": "phase-failure-reason-change",
                           "base": {"status": base_verdict}, "candidate": {"status": candidate_verdict}})
        elif base_verdict == "FAIL":
            persistent_phase_failures.append(phase)
    return {
        "schema": "kb.journey-studio-comparison/v1",
        "status": "REGRESSION" if any(item["change"] in {
            "regression", "failure-reason-change", "status-change",
            "phase-verdict-change", "phase-failure-reason-change",
        } for item in deltas)
                 else "COMPARABLE_WITH_PERSISTENT_FAILURES" if persistent_failures or persistent_phase_failures
                 else "COMPARABLE",
        "phaseCounts": {phase: {"base": len(base[phase]["tests"]),
                                 "candidate": len(candidate[phase]["tests"])} for phase in PHASES},
        "deltaCount": len(deltas),
        "persistentFailureCount": len(persistent_failures),
        "persistentFailedPhaseCount": len(persistent_phase_failures),
        "persistentFailedPhases": persistent_phase_failures,
        "deltas": deltas,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True, type=Path)
    parser.add_argument("--candidate", required=True, type=Path)
    parser.add_argument("--base-product-sha", required=True)
    parser.add_argument("--candidate-product-sha", required=True)
    parser.add_argument("--harness-sha", required=True)
    parser.add_argument("--runner-image-id", required=True)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    try:
        if args.base_product_sha == args.candidate_product_sha:
            raise EvidenceError("base and candidate product SHAs must differ")
        if not re.fullmatch(r"[0-9a-f]{40}", args.harness_sha):
            raise EvidenceError("harness SHA is not a full lowercase commit SHA")
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", args.runner_image_id):
            raise EvidenceError("runner image is not an immutable image ID")
        base_provenance, base_reports = verify_side(args.base, args.base_product_sha, args.harness_sha, args.runner_image_id)
        candidate_provenance, candidate_reports = verify_side(
            args.candidate, args.candidate_product_sha, args.harness_sha, args.runner_image_id)
        result = compare(base_reports, candidate_reports)
        result.update({
            "baseProductSha": args.base_product_sha,
            "candidateProductSha": args.candidate_product_sha,
            "harnessSha": args.harness_sha,
            "runnerImageId": args.runner_image_id,
            "baseProductArchiveSha256": base_provenance["productArchiveSha256"],
            "candidateProductArchiveSha256": candidate_provenance["productArchiveSha256"],
        })
        args.output.mkdir(parents=True, exist_ok=True)
        json_path = args.output / "comparison.json"
        json_path.write_text(json.dumps(result, sort_keys=True, separators=(",", ":")) + "\n", encoding="utf-8")
        json_path.chmod(0o600)
        lines = [
            "# Studio comparison",
            "",
            f"- Result: **{result['status']}**",
            f"- Product baseline: `{args.base_product_sha}`",
            f"- Product candidate: `{args.candidate_product_sha}`",
            f"- Harness: `{args.harness_sha}`",
            f"- Runner image: `{args.runner_image_id}`",
            f"- Delta tests: {result['deltaCount']}",
            f"- Persistent failed tests: {result['persistentFailureCount']}",
            "",
            "| Studio phase | Base tests | Candidate tests |",
            "| --- | ---: | ---: |",
        ]
        for phase, counts in result["phaseCounts"].items():
            lines.append(f"| {phase} | {counts['base']} | {counts['candidate']} |")
        if result["deltas"]:
            lines.extend(["", "## Differences", ""])
            for delta in result["deltas"]:
                cases = delta.get("base", {}).get("caseIds", [])
                detail = f" for `{', '.join(cases)}`" if cases else ""
                lines.append(f"- `{delta['change']}` in `{delta['phase']}`{detail}")
        md_path = args.output / "comparison.md"
        md_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        md_path.chmod(0o600)
        print("\n".join(lines))
        return 1 if result["status"] == "REGRESSION" else 0
    except (EvidenceError, OSError, json.JSONDecodeError, KeyError, TypeError) as error:
        print(f"Studio comparison failed closed: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
