import json
import hashlib
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from scoreboard import write_scoreboards

from pr_delta import (Evidence, SelectionEvidence, check_pr, freeze_mode_pair_is_unchanged_pass,
                      container_lifecycle_is_complete, freeze_scoreboards, plan_claims,
                      compare_pnpm_audit_reports, protected_kb_runner_freeze_policy_matches,
                      protected_exact_security_policy_matches, protected_react_router_security_policy_matches,
                      dependency_cooldown_evidence_matches, security_policy_kind,
                      selected_raw_projection,
                      without_devkit_coverage_tasks)


class PullRequestDeltaTests(unittest.TestCase):
    # case: S-262.21
    def test_policy_only_change_selects_no_product_claims(self):
        self.assertEqual(plan_claims([
            "docs/qa/scenarios/S-262-journey-batch-on-github.md",
            "e2e/journey/pr_delta.py", "e2e/journey/test_pr_delta.py",
            "scripts/ci/journey-kb-runner-freeze.json",
            "scripts/ci/journey-react-router-security.json",
            "scripts/ci/journey-cross-spawn-security.json", ".github/workflows/journey-pr.yml",
            "scripts/ci/journey-dependency-cooldown-tests.json",
            "scripts/ci/journey-cross-spawn-after-cooldown-security.json",
        ]), [])

    # case: S-262.21
    def test_protected_freeze_fingerprint_binds_exact_paths_and_raw_content(self):
        raw = b":100644 100644 " + b"a" * 40 + b" " + b"b" * 40 + b" M\0tools/kb-runner/README.md\0"
        policy = json.dumps({
            "schema": "kb.journey-kb-runner-freeze/v1",
            "rawDiffSha256": hashlib.sha256(raw).hexdigest(),
            "paths": ["tools/kb-runner/README.md"],
        })
        self.assertTrue(protected_kb_runner_freeze_policy_matches(
            policy, ["tools/kb-runner/README.md"], raw))
        self.assertFalse(protected_kb_runner_freeze_policy_matches(
            policy, ["tools/kb-runner/README.md", "other"], raw))
        self.assertFalse(protected_kb_runner_freeze_policy_matches(
            policy, ["tools/kb-runner/README.md"], raw + b"extra"))
        for invalid in (
            json.dumps({**json.loads(policy), "extra": True}),
            json.dumps({**json.loads(policy), "paths": ["other"]}),
            "not-json",
        ):
            with self.subTest(invalid=invalid):
                self.assertFalse(protected_kb_runner_freeze_policy_matches(
                    invalid, ["tools/kb-runner/README.md"], raw))

    # case: S-262.21
    def test_protected_react_router_policy_binds_only_the_exact_lockfile_diff(self):
        raw = b":100644 100644 " + b"a" * 40 + b" " + b"b" * 40 + b" M\0pnpm-lock.yaml\0"
        policy = json.dumps({
            "schema": "kb.journey-router-security/v1",
            "rawDiffSha256": hashlib.sha256(raw).hexdigest(),
            "paths": ["pnpm-lock.yaml"],
            "journeyClaims": ["S-010.1"],
            "auditSnapshots": {"base": {"totalDependencies": 1}, "candidate": {"totalDependencies": 1}},
            "persistentAdvisories": [{"ghsa": "GHSA-ghv9-86vm-4v8m", "module": "cross-spawn",
                                      "severity": "critical"}],
            "requiredAdvisories": [{"ghsa": "GHSA-2rq8-3rm6-2w8f", "module": "react-router", "severity": "high"}],
        })
        self.assertIsNotNone(protected_react_router_security_policy_matches(policy, ["pnpm-lock.yaml"], raw))
        self.assertIsNone(protected_react_router_security_policy_matches(
            policy, ["pnpm-lock.yaml", "pnpm-workspace.yaml"], raw))
        self.assertIsNone(protected_react_router_security_policy_matches(policy, ["pnpm-lock.yaml"], raw + b"x"))
        for invalid in ("not-json", json.dumps({**json.loads(policy), "extra": True}),
                        json.dumps({**json.loads(policy), "paths": ["other"]})):
            with self.subTest(invalid=invalid):
                self.assertIsNone(protected_react_router_security_policy_matches(
                    invalid, ["pnpm-lock.yaml"], raw))

    # case: S-262.21
    def test_protected_cross_spawn_policy_binds_exact_diff_and_security_claims(self):
        raw = b":100644 100644 " + b"a" * 40 + b" " + b"b" * 40 + b" M\0pnpm-lock.yaml\0"
        policy = json.dumps({
            "schema": "kb.journey-cross-spawn-security/v1",
            "rawDiffSha256": hashlib.sha256(raw).hexdigest(),
            "paths": ["pnpm-lock.yaml"],
            "journeyClaims": ["PC-001.2", "S-002.1", "S-010.1"],
            "auditSnapshots": {"base": {"totalDependencies": 1}, "candidate": {"totalDependencies": 1}},
            "persistentAdvisories": [{"ghsa": "GHSA-p98j-92pf-mc4p", "module": "dompurify",
                                      "severity": "low"}],
            "requiredAdvisories": [{"ghsa": "GHSA-ghv9-86vm-4v8m", "module": "cross-spawn",
                                    "severity": "critical"}],
        })
        self.assertIsNotNone(protected_react_router_security_policy_matches(
            policy, ["pnpm-lock.yaml"], raw))
        self.assertIsNotNone(protected_exact_security_policy_matches(
            policy, ["pnpm-lock.yaml"], raw, "kb.journey-cross-spawn-security/v1"))
        self.assertIsNone(protected_exact_security_policy_matches(
            policy, ["pnpm-lock.yaml"], raw, "kb.journey-router-security/v1"))
        self.assertIsNone(protected_react_router_security_policy_matches(
            policy, ["pnpm-lock.yaml", "pnpm-workspace.yaml"], raw))
        self.assertIsNone(protected_react_router_security_policy_matches(
            policy, ["pnpm-lock.yaml"], raw + b"x"))

    # case: S-262.21
    def test_dependency_cooldown_policy_and_receipt_are_exact_and_not_audit_evidence(self):
        raw = b":100644 100644 " + b"a" * 40 + b" " + b"b" * 40 + b" M\0scripts/ci/dependency-cooldown.test.mjs\0"
        policy = json.dumps({
            "schema": "kb.journey-dependency-cooldown-tests/v1",
            "rawDiffSha256": hashlib.sha256(raw).hexdigest(),
            "paths": ["scripts/ci/dependency-cooldown.test.mjs"],
            "journeyClaims": ["S-010.1"],
        })
        self.assertIsNotNone(protected_exact_security_policy_matches(
            policy, ["scripts/ci/dependency-cooldown.test.mjs"], raw,
            "kb.journey-dependency-cooldown-tests/v1"))
        self.assertIsNone(protected_exact_security_policy_matches(
            policy, ["scripts/ci/dependency-cooldown.test.mjs"], raw + b"x",
            "kb.journey-dependency-cooldown-tests/v1"))
        self.assertIsNone(protected_exact_security_policy_matches(
            json.dumps({**json.loads(policy), "auditSnapshots": {}}),
            ["scripts/ci/dependency-cooldown.test.mjs"], raw,
            "kb.journey-dependency-cooldown-tests/v1"))
        self.assertEqual(security_policy_kind(json.loads(policy)), "dependency-cooldown-tests")
        with tempfile.TemporaryDirectory() as directory:
            evidence_path = Path(directory) / "evidence.json"
            valid = {"schema": "kb.journey-dependency-cooldown-evidence/v1",
                     "candidateSha": "b" * 40, "nodeTests": "PASS", "pythonTests": "PASS"}
            evidence_path.write_text(json.dumps(valid))
            self.assertTrue(dependency_cooldown_evidence_matches(evidence_path, "b" * 40))
            for field, value in (("candidateSha", "c" * 40), ("nodeTests", "FAIL"),
                                 ("pythonTests", "MISSING")):
                evidence_path.write_text(json.dumps({**valid, field: value}))
                self.assertFalse(dependency_cooldown_evidence_matches(evidence_path, "b" * 40))
            evidence_path.write_text("{}")
            self.assertFalse(dependency_cooldown_evidence_matches(evidence_path, "b" * 40))

    # case: S-262.21
    def test_paired_audit_requires_exact_removals_and_rejects_new_or_worsened_findings(self):
        required = [
            {"ghsa": "GHSA-2rq8-3rm6-2w8f", "module": "react-router", "severity": "high"},
            {"ghsa": "GHSA-qhgm-jj2j-75wj", "module": "react-router", "severity": "high"},
            {"ghsa": "GHSA-mjj8-rxh9-q8f5", "module": "react-router", "severity": "moderate"},
        ]
        policy = {
            "requiredAdvisories": required,
            "persistentAdvisories": [
                {"ghsa": "GHSA-ghv9-86vm-4v8m", "module": "cross-spawn", "severity": "critical"},
            ],
            "auditSnapshots": {
                "base": {"totalDependencies": 5},
                "candidate": {"totalDependencies": 6},
            },
        }

        def advisory(ghsa, module, severity, version, paths):
            return {"github_advisory_id": ghsa, "module_name": module, "severity": severity,
                    "title": "fixture advisory", "vulnerable_versions": "<1", "patched_versions": ">=1",
                    "url": "https://example.test/advisory", "findings": [
                        {"version": version, "paths": paths, "dev": True, "optional": False, "bundled": False},
                    ]}

        before_advisories = {
            "1": advisory("GHSA-ghv9-86vm-4v8m", "cross-spawn", "critical", "0.9", [".>eslint>cross-spawn"]),
            "2": advisory(required[0]["ghsa"], "react-router", "high", "0.8", [".>react-router"]),
            "3": advisory(required[1]["ghsa"], "react-router", "high", "0.8", [".>react-router-dom>react-router"]),
            "4": advisory(required[2]["ghsa"], "react-router", "moderate", "0.8", [".>react-router-dom>react-router"]),
        }
        after_advisories = {
            "1": advisory("GHSA-ghv9-86vm-4v8m", "cross-spawn", "critical", "0.9", [".>eslint>cross-spawn"]),
        }

        def report(advisories, *, total_dependencies=None, bad_counts=False):
            counts = {"info": 0, "low": 0, "moderate": 0, "high": 0, "critical": 0}
            for entry in advisories.values():
                counts[entry["severity"]] += 1
            if bad_counts:
                counts["low"] += 1
            return json.dumps({"advisories": advisories, "metadata": {
                "vulnerabilities": counts, "dependencies": 4, "devDependencies": 1,
                "optionalDependencies": 1,
                "totalDependencies": total_dependencies if total_dependencies is not None
                else (5 if len(advisories) > 1 else 6),
            }})

        summary, passed = compare_pnpm_audit_reports(report(before_advisories), report(after_advisories), 1, 1, policy)
        self.assertTrue(passed, summary)
        self.assertIn("no new or worsened", summary)

        cases = []
        cases.append((before_advisories, {**after_advisories, "2": before_advisories["2"]}, 1, 1))
        new_advisories = {**after_advisories, "5": advisory("GHSA-aaa1-bbb2-ccc3", "new-package", "low", "0.9", [".>new-package"])}
        cases.append((before_advisories, new_advisories, 1, 1))
        worsened = {**after_advisories, "1": advisory("GHSA-ghv9-86vm-4v8m", "cross-spawn", "critical", "0.9", [".>new>cross-spawn"])}
        cases.append((before_advisories, worsened, 1, 1))
        for old, new, old_code, new_code in cases:
            with self.subTest(candidate=list(new)):
                summary, passed = compare_pnpm_audit_reports(
                    report(old), report(new, total_dependencies=6), old_code, new_code, policy)
                self.assertFalse(passed, summary)

        self.assertFalse(compare_pnpm_audit_reports("{}", report(after_advisories), 1, 1, policy)[1])
        self.assertFalse(compare_pnpm_audit_reports(report(before_advisories, bad_counts=True),
                                                   report(after_advisories), 1, 1, policy)[1])
        self.assertFalse(compare_pnpm_audit_reports(report(before_advisories), report(after_advisories),
                                                   2, 1, policy)[1])

    # case: S-262.21
    def test_security_exception_still_requires_all_four_passing_journey_reports(self):
        policy = {"journeyClaims": ["S-010.1"]}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            base, candidate, audits = root / "base", root / "candidate", root / "audits"
            audits.mkdir()
            self.write_mode(base, "a" * 40, "PASS", "PASS")
            self.write_mode(candidate, "b" * 40, "PASS", "PASS")
            with patch("pr_delta.security_policy_for_diff", return_value=policy), \
                    patch("pr_delta.compare_protected_security_audits",
                          return_value=("Verified paired pnpm audit.", True)), \
                    patch("pr_delta.materialize_case_catalog", return_value=root), \
                    patch("pr_delta.freeze_mode_pair_is_unchanged_pass", return_value=True):
                summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40, ["S-010.1"], audits)
                self.assertTrue(passed, summary)
                self.assertIn("Verified protected security improvement", summary)
            with patch("pr_delta.security_policy_for_diff", return_value=policy), \
                    patch("pr_delta.compare_protected_security_audits",
                          return_value=("Verified paired pnpm audit.", True)), \
                    patch("pr_delta.materialize_case_catalog", return_value=root), \
                    patch("pr_delta.freeze_mode_pair_is_unchanged_pass", return_value=False):
                summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40, ["S-010.1"], audits)
                self.assertFalse(passed, summary)
                self.assertIn("all four profiles", summary)
                candidate_secured_run = candidate / "secured" / "run.json"
                candidate_secured_run.unlink()
                summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40, ["S-010.1"], audits)
                self.assertFalse(passed, summary)
                self.assertIn("secured", summary)

    # case: S-262.21
    def test_dependency_cooldown_neutral_exception_requires_bound_test_receipt_and_four_pass_modes(self):
        policy = {"schema": "kb.journey-dependency-cooldown-tests/v1", "journeyClaims": ["S-010.1"]}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            base, candidate = root / "base", root / "candidate"
            self.write_mode(base, "a" * 40, "PASS", "PASS")
            self.write_mode(candidate, "b" * 40, "PASS", "PASS")
            evidence = root / "receipt.json"
            evidence.write_text(json.dumps({"schema": "kb.journey-dependency-cooldown-evidence/v1",
                                            "candidateSha": "b" * 40,
                                            "nodeTests": "PASS", "pythonTests": "PASS"}))
            with patch("pr_delta.security_policy_for_diff", return_value=policy), \
                    patch("pr_delta.materialize_case_catalog", return_value=root), \
                    patch("pr_delta.freeze_mode_pair_is_unchanged_pass", return_value=True):
                summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40,
                                           ["S-010.1"], dependency_cooldown_evidence=evidence)
                self.assertTrue(passed, summary)
                self.assertIn("Verified protected dependency cooldown tests", summary)
                summary, passed = check_pr(base, candidate, "a" * 40, "c" * 40,
                                           ["S-010.1"], dependency_cooldown_evidence=evidence)
                self.assertFalse(passed, summary)
                self.assertIn("missing fixed candidate test evidence", summary)
                evidence.unlink()
                summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40,
                                           ["S-010.1"], dependency_cooldown_evidence=evidence)
                self.assertFalse(passed, summary)
                self.assertIn("missing fixed candidate test evidence", summary)
                evidence.write_text(json.dumps({"schema": "kb.journey-dependency-cooldown-evidence/v1",
                                                "candidateSha": "b" * 40,
                                                "nodeTests": "PASS", "pythonTests": "PASS"}))
                with patch("pr_delta.freeze_mode_pair_is_unchanged_pass", return_value=False):
                    summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40,
                                               ["S-010.1"], dependency_cooldown_evidence=evidence)
                self.assertFalse(passed, summary)
                self.assertIn("all four profiles", summary)

    # case: S-262.21
    def test_neutral_freeze_requires_identical_all_pass_evidence_and_scoreboards(self):
        evidence = Evidence("service-local.json", "install", "PASS", "")
        plan = {"steps": ["S-010.1"]}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            (path / "batch-metadata.json").write_text(json.dumps({"result": "PASS"}))
            (path / "service-local.json").write_text(json.dumps({
                "case_run": {"mode": "local"},
                "steps": [{"name": "install", "status": "PASS", "cases": ["S-010.1"],
                           "mode": "local", "message": "passed"}],
            }))
            (path / "container-outcomes.json").write_text(json.dumps({
                "containers": [{"verdict": "runner exited 0"}],
            }))
            (path / "container-verdicts.txt").write_text("runner exited 0\n")
            candidate_path = path / "candidate"
            shutil.copytree(path, candidate_path)
            before = SelectionEvidence({("install", "S-010.1"): {evidence}}, {}, plan, path)
            after = SelectionEvidence({("install", "S-010.1"): {evidence}}, {}, plan, candidate_path)
            with patch("pr_delta.freeze_scoreboards", return_value={"complete": {"selection": ["S-010.1"]}}), \
                    patch("pr_delta.selected_owners_have_evidence", return_value=True):
                self.assertTrue(freeze_mode_pair_is_unchanged_pass(
                    "local", before, after, ["S-010.1"], path, path))
                candidate_report = json.loads((candidate_path / "service-local.json").read_text())
                candidate_report["steps"].append({"name": "unreported owner row", "status": "SKIPPED",
                                                  "cases": ["S-010.1"], "mode": "local",
                                                  "message": "owner did not run"})
                (candidate_path / "service-local.json").write_text(json.dumps(candidate_report))
                self.assertFalse(freeze_mode_pair_is_unchanged_pass(
                    "local", before, after, ["S-010.1"], path, path))
                shutil.copy2(path / "service-local.json", candidate_path / "service-local.json")
                (candidate_path / "container-verdicts.txt").unlink()
                self.assertFalse(freeze_mode_pair_is_unchanged_pass(
                    "local", before, after, ["S-010.1"], path, path))
                failed = SelectionEvidence({("install", "S-010.1"): {
                    Evidence("service-local.json", "install", "FAIL", "failure")}}, {}, plan, path)
                self.assertFalse(freeze_mode_pair_is_unchanged_pass(
                    "local", before, failed, ["S-010.1"], path, path))
            with patch("pr_delta.freeze_scoreboards", return_value=None), \
                    patch("pr_delta.selected_owners_have_evidence", return_value=True):
                self.assertFalse(freeze_mode_pair_is_unchanged_pass(
                    "local", before, after, ["S-010.1"], path, path))

    # case: S-262.21
    def test_selected_raw_projection_includes_skipped_rows_and_container_lifecycle(self):
        plan = {"steps": ["S-010.1"], "selectedClaimOwners": {"install": ["S-010.1"]},
                "prerequisiteSteps": []}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            (path / "service-local.json").write_text(json.dumps({
                "case_run": {"mode": "local"}, "steps": [],
            }))
            empty_projection = selected_raw_projection(path, "local", plan)
            report = json.loads((path / "service-local.json").read_text())
            report["steps"].append({"name": "install", "status": "SKIPPED", "cases": ["S-010.1"],
                                    "mode": "local", "message": "owner did not run"})
            (path / "service-local.json").write_text(json.dumps(report))
            skipped_projection = selected_raw_projection(path, "local", plan)
            self.assertNotEqual(empty_projection, skipped_projection)

            outcomes = {"containers": [{"verdict": "runner exited 0"}]}
            (path / "container-outcomes.json").write_text(json.dumps(outcomes))
            (path / "container-verdicts.txt").write_text("runner exited 0\n")
            self.assertTrue(container_lifecycle_is_complete(path))
            (path / "container-verdicts.txt").write_text("\n")
            self.assertFalse(container_lifecycle_is_complete(path))

    # case: S-262.21
    def test_selected_raw_projection_sorts_rows_with_missing_optional_fields(self):
        plan = {"steps": ["S-010.1"], "selectedClaimOwners": {"install": ["S-010.1"]},
                "prerequisiteSteps": []}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            rows = [
                {"name": "install", "status": "SKIPPED", "cases": ["S-010.1"],
                 "message": "owner did not run"},
                {"name": "install", "status": "SKIPPED", "cases": ["S-010.1"],
                 "message": "owner did not run", "stepId": "case:S-010.1", "capability": "journey"},
            ]
            report_path = path / "service-local.json"
            report_path.write_text(json.dumps({"case_run": {"mode": "local"}, "steps": rows}))
            projection = selected_raw_projection(path, "local", plan)
            self.assertIsNotNone(projection)
            report_path.write_text(json.dumps({"case_run": {"mode": "local"}, "steps": list(reversed(rows))}))
            self.assertEqual(projection, selected_raw_projection(path, "local", plan))
            (path / "service-auth-local.json").write_text(json.dumps({
                "case_run": {"mode": "local", "claims": [
                    {"claimId": "S-010.1", "status": "FAIL"},
                ]},
                "steps": [],
            }))
            self.assertNotEqual(projection, selected_raw_projection(path, "local", plan))

    # case: S-262.21
    def test_scoreboards_validate_against_their_own_case_catalogs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            base_catalog, candidate_catalog = root / "base-catalog", root / "candidate-catalog"
            reports = root / "reports"
            base_catalog.mkdir()
            candidate_catalog.mkdir()
            reports.mkdir()
            active = "---\nid: S-010\ntitle: Install\nstatus: active\nrelease: false\nmodes: [local, secured]\n---\n| S-010.1 | Install | result |\n"
            retired_active = "---\nid: S-237\ntitle: Runner\nstatus: active\nrelease: false\nmodes: [local, secured]\n---\n| S-237.1 | Runner | result |\n"
            retired_historical = retired_active.replace("status: active", "status: historical")
            (base_catalog / "S-010.md").write_text(active)
            (base_catalog / "S-237.md").write_text(retired_active)
            (candidate_catalog / "S-010.md").write_text(active)
            (candidate_catalog / "S-237.md").write_text(retired_historical)
            for mode in ("local", "secured"):
                (reports / f"service-{mode}.json").write_text(json.dumps({
                    "case_run": {"mode": mode},
                    "steps": [{"name": "install", "status": "PASS", "cases": ["S-010.1"],
                               "mode": mode, "message": "passed"}],
                }))
            write_scoreboards(reports, base_catalog, ["S-010.1"])
            base_boards = freeze_scoreboards(reports, ["S-010.1"], base_catalog)
            write_scoreboards(reports, candidate_catalog, ["S-010.1"])
            candidate_boards = freeze_scoreboards(reports, ["S-010.1"], candidate_catalog)
            self.assertIsNotNone(base_boards)
            self.assertIsNotNone(candidate_boards)
            self.assertNotEqual(base_boards, candidate_boards)

    # case: S-262.21
    def test_selects_bounded_product_scope_from_paths(self):
        self.assertEqual(plan_claims(["docs/plans/changes.md", "e2e/journey/test_pr_delta.py"]), [])
        self.assertEqual(
            plan_claims(["e2e/journey/installer_case_steps.py"]),
            ["PC-001.10", "PC-001.2", "S-025.7", "S-025.8"],
        )
        self.assertEqual(plan_claims(["tools/kb-create/main.go"]), ["PC-001.10", "PC-001.2"])
        self.assertEqual(plan_claims(["e2e/journey/marketplace_steps.py", "docs/guide.md"]),
                         ["S-010.1", "S-010.8", "S-012.1"])
        self.assertIn("S-160.5", plan_claims(["e2e/journey/plugin_author_steps.py"]))
        self.assertEqual(plan_claims(["services/workflow/daemon/src/api/workflows-api.ts"]),
                         ["S-002.1", "S-006.3", "S-007.1", "S-056.1"])
        self.assertEqual(plan_claims(["tools/kb-devkit/internal/engine/executor.go"]), [])
        self.assertIn("PC-001.2", plan_claims(["tools/kb-devkit/internal/engine/executor.go", "tools/kb-create/main.go"]))
        self.assertEqual(plan_claims(["e2e/docker-compose.platform.yml", "e2e/docker-compose.oauth-ci.yml",
                                     "e2e/platform/entrypoint.sh"]), [])
        self.assertIn("PC-001.2", plan_claims(["e2e/docker-compose.yml", "e2e/journey/docker-compose.yml"]))
        self.assertIn("PC-001.2", plan_claims(["e2e/platform/prepare-release-index.mjs"]))
        self.assertIn("PC-001.2", plan_claims(["core/runtime/src/main.ts"]))
        self.assertTrue(plan_claims(["services/new-service/src/main.ts"]))

    # case: S-262.21
    def test_native_macos_report_contract_does_not_select_linux_product_claims(self):
        reporting_paths = [
            "e2e/journey/native-macos-install.mjs",
            "plugins/qa/tests/__tests__/cli/qa-coverage-show.cli.test.ts",
        ]
        self.assertEqual(plan_claims(reporting_paths), [])
        for product_path in ("e2e/journey/runner.py", "plugins/qa/src/manifest.ts", "tools/kb-create/main.go"):
            with self.subTest(product_path=product_path):
                self.assertTrue(plan_claims([product_path]))
                self.assertEqual(plan_claims([*reporting_paths, product_path]), plan_claims([product_path]))

    # case: S-262.21
    def test_only_devkit_coverage_tasks_are_outside_installed_scope(self):
        base = (
            "tasks:\n"
            "  build:\n"
            "    - command: build-platform\n\n"
            "  test:coverage:\n"
            "    - command: vitest --coverage\n\n"
            "    - command: go test -coverprofile=coverage.out\n\n"
            "  test:\n"
            "    - command: make test\n\n"
            "coverage:\n"
            "  thresholds: {}\n"
        )
        split = base.replace("    - command: go test", "  test:coverage:go:\n    - command: go test", 1)
        product_config = without_devkit_coverage_tasks(base)
        self.assertEqual(product_config, without_devkit_coverage_tasks(split))
        self.assertNotEqual(product_config, without_devkit_coverage_tasks(split.replace("build-platform", "true")))
        self.assertNotEqual(product_config, without_devkit_coverage_tasks(split.replace("make test", "true")))
        self.assertNotEqual(product_config, without_devkit_coverage_tasks(split.replace("thresholds: {}", "thresholds: null")))
        self.assertEqual(plan_claims(["devkit.yaml"]), ["PC-001.2", "S-002.1", "S-010.1"])

    # case: S-262.23
    def test_shared_compose_selects_installed_claims_but_platform_overlay_is_fixture(self):
        self.assertEqual(plan_claims(["e2e/docker-compose.yml"]), ["PC-001.2", "S-002.1", "S-010.1"])
        self.assertEqual(plan_claims(["e2e/docker-compose.platform.yml"]), [])

    # case: S-262.24
    def test_manual_legacy_specs_do_not_select_installed_claims(self):
        legacy = "e2e/tests/specs/platform/plugins.spec.ts"
        active = "e2e/shared/src/auth.ts"
        self.assertEqual(plan_claims([legacy]), [])
        self.assertEqual(plan_claims(["e2e/_global/ci.zone.json"]), [])
        self.assertTrue(plan_claims([active]))
        self.assertEqual(plan_claims([legacy, active]), plan_claims([active]))

    # case: S-262.21
    def test_requires_real_improvement_and_rejects_regressions_and_missing_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            base, candidate = root / "base", root / "candidate"
            self.write_mode(base, "a" * 40, "PASS", "FAIL")
            for local, secured, expected in (("PASS", "PASS", True), ("FAIL", "PASS", False),
                                              ("PASS", "FAIL", False), (None, "PASS", False)):
                with self.subTest(local=local, secured=secured):
                    self.write_mode(candidate, "b" * 40, local, secured)
                    summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40, ["S-010.1"])
                    self.assertEqual(passed, expected, summary)
                    if local == "FAIL":
                        self.assertIn("PASS → FAIL", summary)
            summary, passed = check_pr(base, candidate, "a" * 40, "c" * 40, ["S-010.1"])
            self.assertFalse(passed)
            self.assertIn("commit", summary)

    # case: S-262.21
    def test_explicit_block_for_a_single_owner_can_recover(self):
        with tempfile.TemporaryDirectory() as directory:
            base, candidate = Path(directory) / "base", Path(directory) / "candidate"
            self.write_mode(candidate, "b" * 40, "PASS", "PASS")
            for status, mode, owner_count, row_count, expected in (
                ("BLOCKED", "secured", 1, 1, True), ("PASS", "secured", 1, 1, False),
                ("BLOCKED", "local", 1, 1, False), ("BLOCKED", "secured", 2, 1, False),
                ("BLOCKED", "secured", 1, 0, False), ("BLOCKED", "secured", 1, 2, False),
            ):
                with self.subTest(status=status, mode=mode, owners=owner_count, rows=row_count):
                    self.write_mode(base, "a" * 40, "PASS", "BLOCKED")
                    plan_path = base / "secured" / "selection-plan.json"
                    plan = json.loads(plan_path.read_text())
                    if owner_count == 2:
                        plan["selectedClaimOwners"]["second owner"] = ["S-010.1"]
                    plan_path.write_text(json.dumps(plan))
                    report_path = base / "secured" / "service-secured.json"
                    report = json.loads(report_path.read_text())
                    report["steps"] = [{"name": f"fixture block {i}", "mode": mode, "status": status,
                                        "cases": ["S-010.1"], "message": "required fixture was not ready"}
                                       for i in range(row_count)]
                    report_path.write_text(json.dumps(report))
                    (base / "secured" / "installer-case-secured.json").write_text(json.dumps({
                        "case_run": {"mode": "secured"},
                        "steps": [{"name": "selected step never ran: install (claim S-010.1)",
                                   "capability": "journey.selection", "status": "FAIL", "cases": ["S-010.1"],
                                   "message": "selected step never ran: install (claim S-010.1)"}],
                    }))
                    summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40, ["S-010.1"])
                    self.assertEqual(passed, expected, summary)
                    fragment = "secured / S-010.1 / install" if expected or row_count == 2 else "missing evidence"
                    self.assertIn(fragment, summary)

    # case: S-262.21
    def test_multiple_explicit_blocks_must_stay_identical(self):
        def replace_owner_with_blockers(root, blockers):
            path = root / "local" / "service-local.json"
            report = json.loads(path.read_text())
            report["steps"] = [
                {"name": name, "status": status, "message": reason, "cases": ["S-010.1"]}
                for name, status, reason in blockers
            ]
            path.write_text(json.dumps(report))

        expected_blocks = [
            ("fixture lint", "BLOCKED", "fixture is not installed"),
            ("workflow run", "BLOCKED", "could not read /tmp/kb-journey-home-1_fwdorq/.kb/projects.json"),
        ]
        with tempfile.TemporaryDirectory() as directory:
            base, candidate = Path(directory) / "base", Path(directory) / "candidate"
            self.write_mode(base, "a" * 40, "BLOCKED", "FAIL")
            replace_owner_with_blockers(base, expected_blocks)
            for blocks, expected in (
                (expected_blocks, True),
                ([*expected_blocks[:1], ("workflow run", "BLOCKED",
                                         "could not read /tmp/kb-journey-home-0nt645hm/.kb/projects.json")], True),
                (expected_blocks[1:], False),
                ([*expected_blocks[:1], ("another step", "BLOCKED", "fixture is not installed")], False),
                ([*expected_blocks[:1], ("workflow run", "BLOCKED", "registry is not ready")], False),
                ([*expected_blocks[:1], ("workflow run", "PASS", "passed")], False),
                ([], False),
            ):
                with self.subTest(blocks=blocks):
                    self.write_mode(candidate, "b" * 40, "BLOCKED", "PASS")
                    replace_owner_with_blockers(candidate, blocks)
                    summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40, ["S-010.1"])
                    self.assertEqual(passed, expected, summary)

    # case: S-262.21
    def test_workflow_child_recovery_requires_matching_legacy_runner_and_unchanged_siblings(self):
        owner = "initialize solo project workflow"
        local_report = "installer-case-local-agent-explore-default.json"
        secured_report = "installer-case-secured-human-explore-secured.json"

        def write_workflow_run(root, sha, *, candidate, claim="S-002.1", changed_lint=False,
                               misplaced=False, ambiguous=False):
            for mode, installer in (("local", local_report), ("secured", secured_report)):
                runner = f"service-{mode}:explore"
                directory = root / mode
                directory.mkdir(parents=True, exist_ok=True)
                report_scope = {"mode": mode}
                blockers = [{"name": "workflow fixture lint", "status": "BLOCKED", "cases": [claim],
                             "message": "different cause" if changed_lint else "fixture not installed"}]
                if not candidate:
                    blockers.append({"name": "workflow execution journey", "status": "BLOCKED",
                                     "cases": [claim], "message": "adapter fixture could not read project registry"})
                plan = {"selection": [claim], "steps": [claim], "selectedClaimOwners": {owner: [claim]},
                        "prerequisiteSteps": [], "runners": [runner], "owners": {runner: [claim]}}
                if candidate:
                    plan["selectedOwningStepsByRunner"] = {runner: {owner: [claim]}}
                    if ambiguous:
                        other = f"service-marketplace-registry:{mode}"
                        plan["runners"].append(other)
                        plan["selectedOwningStepsByRunner"][other] = {owner: [claim]}
                reports = {
                    "run.json": {"commit": sha},
                    "batch-metadata.json": {"commit": sha, "mode": mode, "requestedSelection": [claim],
                                            "result": "PASS" if candidate else "FAIL"},
                    "selection-plan.json": plan,
                    installer: {"case_run": report_scope, "steps": blockers},
                }
                if candidate:
                    filename = f"service-auth-{mode}.json" if misplaced else f"service-{mode}.json"
                    reports[filename] = {"case_run": report_scope, "steps": [
                        {"name": owner, "status": "PASS", "cases": [claim], "message": "passed"},
                    ]}
                for name, value in reports.items():
                    (directory / name).write_text(json.dumps(value), encoding="utf-8")

        for claim, changes, expected in (
            ("S-002.1", {}, True),
            ("S-002.1", {"changed_lint": True}, False),
            ("S-002.1", {"misplaced": True}, False),
            ("S-002.1", {"ambiguous": True}, False),
            ("S-010.1", {}, False),
        ):
            with self.subTest(claim=claim, changes=changes), tempfile.TemporaryDirectory() as directory:
                base, candidate = Path(directory) / "base", Path(directory) / "candidate"
                write_workflow_run(base, "a" * 40, candidate=False, claim=claim)
                write_workflow_run(candidate, "b" * 40, candidate=True, claim=claim, **changes)
                summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40, [claim])
                self.assertEqual(passed, expected, summary)

    # case: S-262.21
    def test_workflow_lint_sibling_recovery_is_checked_when_owner_already_passes(self):
        claim = "S-002.1"
        owner = "initialize solo project workflow"

        def write_run(root, sha, mode, *, lint_status, include_lint=True, ambiguous=False, phantom=False):
            directory = root / mode
            directory.mkdir(parents=True, exist_ok=True)
            selector = f"service-{mode}:explore"
            installer = (f"installer-case-{mode}-agent-explore-default.json" if mode == "local"
                         else f"installer-case-{mode}-human-explore-secured.json")
            plan = {
                "selection": [claim], "steps": [claim], "prerequisiteSteps": [],
                "runners": [selector], "owners": {selector: [claim]},
                "selectedClaimOwners": {owner: [claim]},
                "selectedOwningStepsByRunner": {selector: {owner: [claim]}},
            }
            if ambiguous:
                other = f"service-marketplace-registry:{mode}"
                plan["runners"].append(other)
                plan["selectedOwningStepsByRunner"][other] = {owner: [claim]}
            if phantom:
                plan["runners"].remove(selector)
            (directory / "run.json").write_text(json.dumps({"commit": sha}))
            (directory / "batch-metadata.json").write_text(json.dumps({
                "mode": mode, "commit": sha, "requestedSelection": [claim], "result": "PASS",
            }))
            (directory / "selection-plan.json").write_text(json.dumps(plan))
            (directory / f"service-{mode}.json").write_text(json.dumps({
                "case_run": {"mode": mode},
                "steps": [{"name": owner, "status": "PASS", "message": "passed",
                           "cases": [claim], "mode": mode}],
            }))
            steps = []
            if include_lint:
                message = ("blocked by state fixtures-installed: state probe has not run "
                           "(last mutated by journey/state probe has not run (no case claim))"
                           if lint_status == "BLOCKED" else "passed")
                steps = [{"name": "workflow fixture lint", "status": lint_status,
                          "message": message, "cases": [claim], "mode": mode}]
            (directory / installer).write_text(json.dumps({"case_run": {"mode": mode}, "steps": steps}))

        for lint_status, include_lint, ambiguous, phantom, expected in (
            ("PASS", True, False, False, True), ("BLOCKED", True, False, False, False),
            ("PASS", False, False, False, False), ("PASS", True, True, False, False),
            ("PASS", True, False, True, False),
        ):
            with self.subTest(lint_status=lint_status, include_lint=include_lint,
                              ambiguous=ambiguous, phantom=phantom), tempfile.TemporaryDirectory() as temp:
                base, candidate = Path(temp) / "base", Path(temp) / "candidate"
                for mode in ("local", "secured"):
                    write_run(base, "a" * 40, mode, lint_status="BLOCKED")
                    write_run(candidate, "b" * 40, mode, lint_status=lint_status,
                              include_lint=include_lint, ambiguous=ambiguous, phantom=phantom)
                summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40, [claim])
                self.assertEqual(passed, expected, summary)
                if expected:
                    self.assertIn("workflow fixture lint", summary)

    # case: S-262.21
    def test_s120_owner_migration_requires_exact_non_owner_skip_and_owner_pass(self):
        claim = "S-120.1"
        step = "Studio dashboard with empty project registry"
        owner = "service-local:explore"
        non_owner = "agent:commit"
        owner_report = "installer-case-local-agent-explore-default.json"
        non_owner_report = "installer-case-local-agent-commit-default.json"
        mismatch = f"registered for runner(s) {owner}; this execution used {non_owner}"

        def write_s120_mode(root, sha, mode, *, candidate, owner_status=None,
                            non_owner_status=None, non_owner_message=None,
                            non_owner_row_mode=None, multiple_owners=False,
                            include_non_owner_report=True, extra_baseline_service_failure=False):
            directory = root / mode
            directory.mkdir(parents=True, exist_ok=True)
            owner_status = owner_status or ("PASS" if candidate else "FAIL")
            non_owner_status = non_owner_status or ("SKIPPED" if candidate else "FAIL")
            if mode == "secured":
                selection = [claim]
                plan = {"selection": selection, "steps": [], "selectedClaimOwners": {},
                        "prerequisiteSteps": [], "runners": [], "owners": {},
                        "selectedOwningStepsByRunner": {}}
                result = "NO_SELECTED_CLAIMS"
            else:
                selection = [claim]
                assignments = {owner: {step: [claim]}}
                runner_owners = {owner: [claim], non_owner: []}
                if multiple_owners:
                    assignments[non_owner] = {step: [claim]}
                    runner_owners[non_owner] = [claim]
                else:
                    assignments[non_owner] = {}
                plan = {"selection": selection, "steps": [claim],
                        "selectedClaimOwners": {step: [claim]}, "prerequisiteSteps": [],
                        "runners": [non_owner, owner], "owners": runner_owners,
                        "selectedOwningStepsByRunner": assignments}
                result = "PASS" if candidate and owner_status == "PASS" else "FAIL"
            values = {
                "run.json": {"commit": sha},
                "batch-metadata.json": {"commit": sha, "mode": mode,
                                        "requestedSelection": [claim], "result": result},
                "selection-plan.json": plan,
            }
            if mode == "local":
                values[owner_report] = {
                    "case_run": {"mode": mode},
                    "steps": [{"stepId": f"case:{claim}", "name": step,
                               "status": owner_status, "cases": [claim],
                               "message": "Playwright exited 1" if owner_status == "FAIL" else "passed"}],
                }
                if include_non_owner_report:
                    values[non_owner_report] = {
                        "case_run": {"mode": mode},
                        "steps": [{"stepId": f"case:{claim}", "name": step,
                                   "status": non_owner_status, "cases": [claim],
                                   "message": non_owner_message or mismatch,
                                   **({"mode": non_owner_row_mode} if non_owner_row_mode else {})}],
                    }
                if extra_baseline_service_failure:
                    values["service-local.json"] = {
                        "case_run": {"mode": mode},
                        "steps": [{"stepId": f"case:{claim}", "name": step,
                                   "status": "FAIL", "cases": [claim], "message": "extra service failure"}],
                    }
            for name, value in values.items():
                (directory / name).write_text(json.dumps(value), encoding="utf-8")

        for case, options, expected, extra_baseline in (
            ("exact owner recovery", {}, True, False),
            ("missing explicit non-owner skip", {"include_non_owner_report": False}, False, False),
            ("altered ownership reason", {"non_owner_message": mismatch + " changed"}, False, False),
            ("wrong explicit non-owner mode", {"non_owner_row_mode": "secured"}, False, False),
            ("multiple owners", {"multiple_owners": True}, False, False),
            ("owner still fails", {"owner_status": "FAIL"}, False, False),
            ("extra baseline service failure", {}, False, True),
        ):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                base, candidate = root / "base", root / "candidate"
                for mode in ("local", "secured"):
                    write_s120_mode(base, "a" * 40, mode, candidate=False,
                                    extra_baseline_service_failure=extra_baseline)
                    write_s120_mode(candidate, "b" * 40, mode, candidate=True, **options)
                summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40, [claim])
                self.assertEqual(passed, expected, summary)
                if expected:
                    self.assertIn("Recovered", summary)

    # case: S-262.21
    def test_passing_added_prerequisite_does_not_count_as_recovery(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            base, candidate = root / "base", root / "candidate"
            for base_status, prerequisite_status, expected in (
                ("FAIL", "PASS", True), ("PASS", "PASS", False),
                ("FAIL", "FAIL", False), ("FAIL", None, False),
            ):
                with self.subTest(base_status=base_status, prerequisite_status=prerequisite_status):
                    self.write_mode(base, "a" * 40, "PASS", base_status)
                    self.write_mode(candidate, "b" * 40, "PASS", "PASS",
                                    added_prerequisite=("prepare fixture", prerequisite_status))
                    summary, passed = check_pr(base, candidate, "a" * 40, "b" * 40, ["S-010.1"])
                    self.assertEqual(passed, expected, summary)
                    if prerequisite_status == "FAIL":
                        self.assertIn("MISSING → FAIL", summary)
                    if prerequisite_status is None:
                        self.assertIn("missing evidence", summary)
                    if base_status == "PASS":
                        self.assertIn("No demonstrated improvement.", summary)

    def write_mode(self, root, sha, local_status, secured_status, *, added_prerequisite=None):
        for mode, status in (("local", local_status), ("secured", secured_status)):
            directory = root / mode
            directory.mkdir(parents=True, exist_ok=True)
            values = {
                "run.json": {"commit": sha},
                "batch-metadata.json": {"commit": sha, "mode": mode, "requestedSelection": ["S-010.1"],
                                        "result": "PASS" if status == "PASS" else "FAIL"},
                "selection-plan.json": {"selection": ["S-010.1"], "steps": ["S-010.1"],
                                        "selectedClaimOwners": {"install": ["S-010.1"]}, "prerequisiteSteps": [],
                                        "runners": [f"service-{mode}:explore"]},
                f"service-{mode}.json": {
                    "case_run": {"mode": mode, "claims": [] if status is None else
                                 [{"claimId": "S-010.1", "status": status}]},
                    "steps": [] if status is None else [{"name": "install", "status": status,
                                                         "message": "example failure" if status == "FAIL" else "passed",
                                                         "cases": ["S-010.1"]}],
                },
            }
            if mode == "secured" and added_prerequisite:
                name, prerequisite_status = added_prerequisite
                values["selection-plan.json"]["prerequisiteSteps"].append(name)
                if prerequisite_status is not None:
                    values[f"service-{mode}.json"]["steps"].append({
                        "name": name, "status": prerequisite_status, "message": "prerequisite result",
                    })
            for name, value in values.items():
                (directory / name).write_text(json.dumps(value), encoding="utf-8")
