from __future__ import annotations

import unittest
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from studio_diagnostic_compare import (
    EvidenceError, PHASES, REQUIRED_CASES, collect_tests, compare, verify_side,
)


def reporter(case_id: str = "S-120.1", status: str = "expected", attempt_status: str = "passed") -> dict:
    case_ids = case_id.split()
    return {
        "version": "1.65.1",
        "suites": [{
            "title": "default/cases/studio.spec.js",
            "file": "default/cases/studio.spec.js",
            "line": 0,
            "specs": [{
                "title": "Studio check " + " ".join(f"@{item}" for item in case_ids),
                "tags": case_ids,
                "id": "spec-id",
                "file": "default/cases/studio.spec.js",
                "line": 45,
                "tests": [{
                    "expectedStatus": "passed",
                    "projectId": "",
                    "projectName": "",
                    "status": status,
                    "results": [{
                        "status": attempt_status,
                        "retry": 0,
                        "errors": ([{"message": "fixture failure"}] if attempt_status == "failed" else []),
                    }],
                }],
            }, {
                "title": "Untagged support spec",
                "tags": [],
                "id": "untagged-id",
                "file": "default/cases/support.spec.js",
                "line": 12,
                "tests": [{
                    "expectedStatus": "passed",
                    "projectId": "",
                    "projectName": "",
                    "status": "expected",
                    "results": [{"status": "passed", "retry": 0, "errors": []}],
                }],
            }],
        }],
        "stats": {
            "expected": 1 if status == "unexpected" else 2,
            "unexpected": 1 if status == "unexpected" else 0,
            "skipped": 0,
            "flaky": 0,
        },
    }


def side(status: str = "expected") -> dict[str, dict]:
    result = {}
    for phase in PHASES:
        case_id = sorted(REQUIRED_CASES[phase])[0]
        report = reporter(case_id, status, "failed" if status == "unexpected" else "passed")
        result[phase] = {
            "tests": collect_tests(report),
            "meta": {"status": "FAIL" if status == "unexpected" else "PASS", "message": "same failure"},
        }
    result["selectionSha256"] = "a" * 64
    return result


class StudioDiagnosticCompareTest(unittest.TestCase):
    def test_error_fingerprint_ignores_generated_ant_menu_ids(self) -> None:
        from studio_diagnostic_compare import normalize_error
        base = "strict mode violation: rc-menu-uuid-20304-1-analytics-popup"
        candidate = "strict mode violation: rc-menu-uuid-07152-1-analytics-popup"
        self.assertEqual(normalize_error(base), normalize_error(candidate))

    def test_real_reporter_schema_includes_untagged_tests(self) -> None:
        tests = collect_tests(reporter())
        self.assertEqual(len(tests), 2)
        self.assertEqual(sum(bool(item["caseIds"]) for item in tests.values()), 1)

    def test_identical_persistent_failures_are_reported_without_regression(self) -> None:
        result = compare(side("unexpected"), side("unexpected"))
        self.assertEqual(result["status"], "COMPARABLE_WITH_PERSISTENT_FAILURES")
        self.assertEqual(result["persistentFailureCount"], len(PHASES))

    def test_candidate_failure_after_base_pass_is_regression(self) -> None:
        result = compare(side(), side("unexpected"))
        self.assertEqual(result["status"], "REGRESSION")

    def test_error_fingerprint_ignores_runtime_diagnostics(self) -> None:
        from studio_diagnostic_compare import normalize_error
        base = "(node:8443) invocation evidence: invocations/calls.jsonl:98"
        candidate = "(node:9837) invocation evidence: invocations/calls.jsonl:96"
        self.assertEqual(normalize_error(base), normalize_error(candidate))

    def test_phase_message_ignores_playwright_reporter_duration(self) -> None:
        from studio_diagnostic_compare import normalize_phase_message
        base = "43 passed (3.1m); invocation evidence: invocations/calls.jsonl:98"
        candidate = "43 passed (2.9m); invocation evidence: invocations/calls.jsonl:96"
        self.assertEqual(normalize_phase_message(base), normalize_phase_message(candidate))

    def test_phase_summary_change_is_explained_by_observed_test_delta(self) -> None:
        base = side("unexpected")
        candidate = side("unexpected")
        phase = PHASES[0]
        identity = next(key for key, item in base[phase]["tests"].items()
                        if item["caseIds"])
        candidate[phase]["tests"][identity]["status"] = "expected"
        candidate[phase]["tests"][identity]["attempts"] = [{
            "retry": 0, "status": "passed", "errorFingerprints": [],
        }]
        base[phase]["meta"]["message"] = "Playwright exited 1\\nold test failure summary"
        candidate[phase]["meta"]["message"] = "Playwright exited 1\\nupdated test failure summary"
        result = compare(base, candidate)
        self.assertEqual(result["status"], "COMPARABLE_WITH_PERSISTENT_FAILURES")
        self.assertEqual([delta["change"] for delta in result["deltas"]], ["improvement"])

    def test_test_delta_does_not_hide_a_new_phase_timeout(self) -> None:
        base = side("unexpected")
        candidate = side("unexpected")
        phase = PHASES[0]
        identity = next(key for key, item in base[phase]["tests"].items()
                        if item["caseIds"])
        candidate[phase]["tests"][identity]["status"] = "expected"
        candidate[phase]["tests"][identity]["attempts"] = [{
            "retry": 0, "status": "passed", "errorFingerprints": [],
        }]
        base[phase]["meta"]["message"] = "Playwright exited 1"
        candidate[phase]["meta"]["message"] = "Playwright timed out after 240s"
        result = compare(base, candidate)
        self.assertEqual(result["status"], "REGRESSION")
        self.assertIn("phase-failure-reason-change", [d["change"] for d in result["deltas"]])

    def test_mismatched_test_inventory_fails_closed(self) -> None:
        base = side()
        candidate = side()
        candidate[PHASES[0]]["tests"].pop(next(iter(candidate[PHASES[0]]["tests"])))
        with self.assertRaisesRegex(EvidenceError, "inventory differs"):
            compare(base, candidate)

    def test_flaky_attempt_is_unverified(self) -> None:
        value = reporter(status="flaky", attempt_status="passed")
        with self.assertRaisesRegex(EvidenceError, "flaky"):
            collect_tests(value)

    def test_verify_side_accepts_real_report_schema_with_exact_artifact_allowlist(self) -> None:
        import hashlib
        import json
        import tempfile
        from pathlib import Path
        product_sha = "a" * 40
        harness_sha = "b" * 40
        image_id = "sha256:" + "c" * 64
        archive_sha = "d" * 64
        file_sha = "e" * 64
        proof = {
            "schema": "kb.journey-producer-proof/v1",
            "productSha": product_sha,
            "result": "PASS",
            "scope": "studio-diagnostic",
            "genericUnitSuite": "SKIPPED_PARTIAL_BATCH",
            "candidateArchiveSha256": archive_sha,
            "batchMetadataSha256": file_sha,
        }
        with tempfile.TemporaryDirectory(prefix="studio-side-evidence-") as directory:
            root = Path(directory)
            manifest = {
                "schema": "kb.journey-product-kit/v1",
                "productSha": product_sha,
                "candidateArchiveSha256": archive_sha,
                "producerProof": proof,
                "files": {".journey/release/journey-candidate/release-index.json": file_sha},
            }
            (root / "product-manifest.json").write_text(json.dumps(manifest))
            (root / "producer-proof.json").write_text(json.dumps(proof))
            selected_cases = sorted(set().union(*REQUIRED_CASES.values()))
            selection = {
                "selection": selected_cases,
                "requestedClaims": selected_cases,
                "selectedClaims": selected_cases,
                "excludedClaims": [],
                "area": "studio",
                "mode": "local",
                "runners": ["service-local:explore"],
                "steps": selected_cases,
                "owners": {"service-local:explore": selected_cases},
                "selectedClaimOwners": {},
            }
            selection_bytes = json.dumps(selection).encode()
            (root / "studio-selection-plan.json").write_bytes(selection_bytes)
            (root / "diagnostic-runner-images.tsv").write_text(f"service-local:explore\t{image_id}\n")
            product_manifest_sha = hashlib.sha256((root / "product-manifest.json").read_bytes()).hexdigest()
            provenance = {
                "schema": "kb.journey-studio-side/v1",
                "productSha": product_sha,
                "harnessSha": harness_sha,
                "runnerImageId": image_id,
                "actualRunnerImageId": image_id,
                "runExitCode": 0,
                "productArchiveSha256": archive_sha,
                "productArchiveFileCount": 1,
                "productManifestSha256": product_manifest_sha,
                "studioSelectionSha256": hashlib.sha256(selection_bytes).hexdigest(),
            }
            for phase in PHASES:
                case_id = " ".join(sorted(REQUIRED_CASES[phase]))
                report_name = f"{phase}.playwright.json"
                report = reporter(case_id)
                (root / report_name).write_text(json.dumps(report))
                (root / f"{phase}.meta.json").write_text(json.dumps({
                    "schema": "kb.journey-studio-phase/v1", "phase": phase,
                    "reportFile": report_name, "status": "PASS", "message": "ok",
                }))
                for checkpoint in ("pre", "post"):
                    host_proof = {
                        "schema": "kb.journey-studio-installed-product/v1",
                        "phase": phase,
                        "checkpoint": checkpoint,
                        "productSha": product_sha,
                        "productArchiveSha256": archive_sha,
                        "releaseDigest": "f" * 64,
                        "sealedReleaseIndexPath": ".journey/release/journey-candidate/release-index.json",
                        "releaseIndexSha256": file_sha,
                        "sealedReleaseIndexSha256": file_sha,
                        "installedReleaseIndexSha256": "1" * 64,
                        "receiptSha256": "2" * 64,
                        "receiptId": "receipt-id",
                        "platformVersion": "1.0.0",
                        "launcherSha256": "3" * 64,
                        "installedKbShimSha256": "4" * 64,
                        "installedKbLinkSha256": "5" * 64,
                        "installedKbEntrySha256": "6" * 64,
                        "installedKbEntryPath": "node_modules/@kb-labs/cli-bin/dist/bin.js",
                        "installedKbPackageVersion": "1.0.0",
                        "cliVersion": "1.0.0",
                        "cliCommit": product_sha,
                    }
                    (root / f"{phase}.{checkpoint}-proof.json").write_text(json.dumps(host_proof))
            provenance["evidenceDigests"] = {
                path.name: hashlib.sha256(path.read_bytes()).hexdigest()
                for path in root.iterdir() if path.name != "provenance.json"
            }
            (root / "provenance.json").write_text(json.dumps(provenance))
            _, reports = verify_side(root, product_sha, harness_sha, image_id)
            self.assertEqual(len(reports[PHASES[0]]["tests"]), 2)


if __name__ == "__main__":
    unittest.main()
