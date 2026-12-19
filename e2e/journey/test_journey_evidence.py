from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from io import BytesIO
from unittest.mock import patch

import invocations
from journey_evidence import (apply_clean_install_case_evidence, capture_clean_install_artifacts,
                              bind_release_candidate_to_report, clean_install_evidence_profile,
                              fetch_verified_release_candidate_identity,
                              release_candidate_matrix_problems, verify_release_candidate_identity)
from scoreboard import build_scoreboard
from service_steps import Journey


class ReleaseCandidateMatrixTests(unittest.TestCase):
    source_commit = "a" * 40
    source_tree = "e" * 40
    index_digest = "b" * 64
    release_digest = "f" * 64
    inventory_digest = "c" * 64
    claims = ("S-292.1", "S-348.4")

    def report(self, os_name: str, claims: tuple[str, ...] | None = None,
               *, source_commit: str | None = None, index_digest: str | None = None,
               status: str = "PASS", runner_selector: str = "agent:commit",
               schema: str = "kb.service-journey/v1") -> dict:
        claim_rows = [{"claimId": claim, "kind": "journey", "status": "PASS"}
                      for claim in (claims or self.claims)]
        return {"schema": schema, "status": status,
                "steps": [{"cases": [row["claimId"]], "status": "PASS"} for row in claim_rows], "case_run": {
            "mode": "local",
            "schema": "kb.qa-case-run/v2",
            "runId": f"{os_name}-fixture-run",
            "runId": f"{os_name}-fixture-run",
            "runnerSelector": runner_selector,
            "profile": {"os": os_name, "surface": "cli", "runtime": "node-24"},
            "releaseCandidate": {
                "sourceCommit": source_commit or self.source_commit,
                "sourceTree": self.source_tree,
                "releaseIndexSha256": index_digest or self.index_digest,
                "releaseDigest": self.release_digest,
                "inventorySha256": self.inventory_digest,
            },
            "installedReleaseDigest": self.release_digest,
            "claims": claim_rows,
        }, "execution": {"runnerSelector": runner_selector, "exitCode": 0},
            **({"nativeExecution": {"runnerSelector": runner_selector, "exitCode": 0, "runId": "unit-run"}}
               if os_name == "darwin" else {})}

    def expected(self):
        return {"expected_source_tree": self.source_tree,
                "expected_release_digest": self.release_digest,
                "expected_inventory_sha256": self.inventory_digest}

    def test_same_candidate_must_pass_required_claims_on_both_supported_systems(self):
        problems = release_candidate_matrix_problems(
            [self.report("linux"), self.report("darwin")], required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertEqual(problems, [])

    def test_matrix_fails_closed_when_macos_evidence_is_missing(self):
        problems = release_candidate_matrix_problems(
            [self.report("linux")], required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertTrue(any("darwin" in problem.lower() for problem in problems), problems)

    def test_matrix_rejects_candidate_source_or_index_mismatch(self):
        reports = [self.report("linux", source_commit="c" * 40),
                   self.report("darwin", index_digest="d" * 64)]
        problems = release_candidate_matrix_problems(
            reports, required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertTrue(any("source commit" in problem.lower() for problem in problems), problems)
        self.assertTrue(any("release index" in problem.lower() for problem in problems), problems)

    def test_matrix_rejects_missing_os_profile_or_case_claim(self):
        reports = [self.report("linux"), self.report("darwin", claims=("S-292.1",))]
        reports[0]["case_run"].pop("profile")
        problems = release_candidate_matrix_problems(
            reports, required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertTrue(any("profile" in problem.lower() for problem in problems), problems)
        self.assertTrue(any("S-348.4" in problem for problem in problems), problems)

    def test_matrix_rejects_local_report_without_candidate_identity(self):
        report = self.report("linux")
        report["case_run"].pop("releaseCandidate")
        problems = release_candidate_matrix_problems(
            [report, self.report("darwin")], required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertTrue(any("candidate identity" in problem.lower() for problem in problems), problems)

    def test_matrix_rejects_fail_report_even_when_claim_rows_say_pass_on_either_os(self):
        for os_name in ("linux", "darwin"):
            with self.subTest(os=os_name):
                problems = release_candidate_matrix_problems(
                    [self.report(os_name, status="FAIL"), self.report(
                        "darwin" if os_name == "linux" else "linux")],
                    required_claims=self.claims,
                    expected_source_commit=self.source_commit,
                    expected_release_index_sha256=self.index_digest,
                    **self.expected(),
                )
                self.assertTrue(any("did not complete with PASS" in problem for problem in problems), problems)

    def test_matrix_requires_supported_schema_and_registered_local_runner(self):
        reports = [self.report("linux", schema="kb.service-journey/v0"),
                   self.report("darwin", runner_selector="agent-secured:commit")]
        problems = release_candidate_matrix_problems(
            reports, required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertTrue(any("unsupported Journey report schema" in problem for problem in problems), problems)
        self.assertTrue(any("registered local runner identity" in problem for problem in problems), problems)

    def test_matrix_does_not_accept_claim_pass_without_passing_step_evidence(self):
        report = self.report("linux")
        report["steps"][0]["status"] = "FAIL"
        problems = release_candidate_matrix_problems(
            [report, self.report("darwin")], required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertTrue(any("malformed, unknown, or failing Journey steps" in problem for problem in problems), problems)

        report = self.report("linux")
        report["steps"] = []
        problems = release_candidate_matrix_problems(
            [report, self.report("darwin")], required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertTrue(any("no exclusively passing Journey step evidence" in problem for problem in problems), problems)

    def test_matrix_rejects_native_outer_runner_failure_even_when_inner_report_passes(self):
        reports = [self.report("linux"), self.report("darwin")]
        reports[1]["nativeExecution"]["exitCode"] = 1
        problems = release_candidate_matrix_problems(
            reports, required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertTrue(any("native runner execution" in problem.lower() for problem in problems), problems)
        reports = [self.report("linux"), self.report("darwin")]
        reports[0]["execution"]["exitCode"] = False
        problems = release_candidate_matrix_problems(
            reports, required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertTrue(any("matching runner execution" in problem.lower() for problem in problems), problems)
    def test_matrix_accepts_known_v3_case_run_and_rejects_mismatched_candidate_id(self):
        reports = [self.report("linux"), self.report("darwin")]
        reports[0]["case_run"]["schema"] = "kb.qa-case-run/v3"
        problems = release_candidate_matrix_problems(
            reports, required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertEqual(problems, [])
        reports[0]["case_run"]["candidateId"] = "sha256:" + "1" * 64
        problems = release_candidate_matrix_problems(
            reports, required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertTrue(any("candidateId" in problem for problem in problems), problems)

    def test_only_registered_noninstalling_runner_may_omit_receipt_digest(self):
        report = self.report("linux")
        report["case_run"]["runnerSelector"] = "devkit:agent-guidance"
        report["case_run"].pop("installedReleaseDigest")
        report["execution"]["runnerSelector"] = "devkit:agent-guidance"
        problems = release_candidate_matrix_problems(
            [report], required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            required_os=("linux",), **self.expected(),
        )
        self.assertEqual(problems, [])

        report = self.report("linux")
        report["case_run"].pop("installedReleaseDigest")
        problems = release_candidate_matrix_problems(
            [report], required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            required_os=("linux",), **self.expected(),
        )
        self.assertTrue(any("installed receipt digest" in problem for problem in problems), problems)

    def test_matrix_accepts_known_v3_case_run_and_rejects_mismatched_candidate_id(self):
        reports = [self.report("linux"), self.report("darwin")]
        reports[0]["case_run"]["schema"] = "kb.qa-case-run/v3"
        problems = release_candidate_matrix_problems(
            reports, required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertEqual(problems, [])
        reports[0]["case_run"]["candidateId"] = "sha256:" + "1" * 64
        problems = release_candidate_matrix_problems(
            reports, required_claims=self.claims,
            expected_source_commit=self.source_commit, expected_release_index_sha256=self.index_digest,
            **self.expected(),
        )
        self.assertTrue(any("candidateId" in problem for problem in problems), problems)


class ReleaseCandidateIdentityTests(unittest.TestCase):
    def test_candidate_identity_requires_exact_source_and_index_bytes(self):
        index_bytes = b'{"schema":"kb.release-index/v1"}\n'
        index_sha = hashlib.sha256(index_bytes).hexdigest()
        identity = verify_release_candidate_identity(
            expected_source_commit="a" * 40, actual_source_commit="a" * 40,
            expected_release_index_sha256=index_sha, release_index_bytes=index_bytes,
        )
        self.assertEqual(identity, {
            "sourceCommit": "a" * 40,
            "releaseIndexSha256": index_sha,
        })

    def test_candidate_identity_rejects_wrong_checkout_and_modified_index(self):
        index_bytes = b'{"schema":"kb.release-index/v1"}\n'
        digest = hashlib.sha256(index_bytes).hexdigest()
        with self.assertRaisesRegex(ValueError, "source commit"):
            verify_release_candidate_identity(
                expected_source_commit="a" * 40, actual_source_commit="b" * 40,
                expected_release_index_sha256=digest, release_index_bytes=index_bytes,
            )
        with self.assertRaisesRegex(ValueError, "release index"):
            verify_release_candidate_identity(
                expected_source_commit="a" * 40, actual_source_commit="a" * 40,
                expected_release_index_sha256="c" * 64, release_index_bytes=index_bytes,
            )

    def test_candidate_identity_is_attached_without_promoting_claim_status(self):
        report = {"case_run": {"mode": "local", "claims": [
            {"claimId": "S-292.1", "kind": "journey", "status": "FAIL"},
        ], "installedReleaseDigest": "f" * 64}}
        identity = {"sourceCommit": "a" * 40, "sourceTree": "e" * 40,
                    "releaseIndexSha256": "b" * 64, "releaseDigest": "f" * 64,
                    "inventorySha256": "c" * 64}
        result = bind_release_candidate_to_report(report, identity, os_name="darwin")
        self.assertEqual(result["case_run"]["releaseCandidate"], identity)
        self.assertEqual(result["case_run"]["profile"]["os"], "darwin")
        self.assertEqual(result["case_run"]["claims"][0]["status"], "FAIL")

    def test_candidate_preflight_fetches_exact_candidate_index_from_configured_origin(self):
        index_bytes = b'{"schema":"kb.release-index/v1"}\n'
        digest = hashlib.sha256(index_bytes).hexdigest()
        response = BytesIO(index_bytes)
        response.__enter__ = lambda: response
        response.__exit__ = lambda *_args: None
        with patch("journey_evidence.urllib.request.Request") as request, \
             patch("journey_evidence.urllib.request.urlopen", return_value=response) as opener:
            identity = fetch_verified_release_candidate_identity(
                expected_source_commit="a" * 40, actual_source_commit="a" * 40,
                expected_release_index_sha256=digest, download_base_url="http://origin:8080/",
                opener=opener,
            )
        self.assertEqual(identity["releaseIndexSha256"], digest)
        request.assert_called_once()
        self.assertEqual(request.call_args.args[0],
                         "http://origin:8080/journey-candidate/release-index.json")
        opener.assert_called_once_with(request.return_value, timeout=10)

    def test_candidate_preflight_fails_closed_when_origin_serves_another_index(self):
        response = BytesIO(b'{"schema":"kb.release-index/v1"}\n')
        response.__enter__ = lambda: response
        response.__exit__ = lambda *_args: None
        with self.assertRaisesRegex(ValueError, "does not match the expected release index"):
            fetch_verified_release_candidate_identity(
                expected_source_commit="a" * 40, actual_source_commit="a" * 40,
                expected_release_index_sha256="c" * 64, download_base_url="http://origin:8080",
                opener=lambda *_args, **_kwargs: response,
            )


class ReleaseCandidateReportBindingTests(unittest.TestCase):
    def test_only_reports_written_by_current_runner_are_bound(self):
        import entrypoint

        identity = {"sourceCommit": "a" * 40, "sourceTree": "e" * 40,
                    "releaseIndexSha256": "b" * 64, "releaseDigest": "f" * 64,
                    "inventorySha256": "c" * 64}
        with tempfile.TemporaryDirectory() as temporary:
            report_dir = Path(temporary)
            current = report_dir / "service-local.json"
            current.write_text(json.dumps({"case_run": {"mode": "local",
                                                          "runnerSelector": "agent:commit", "claims": []}}))
            before = entrypoint._report_file_state(report_dir)
            stale = report_dir / "service-old.json"
            stale.write_text(json.dumps({"case_run": {"mode": "local", "claims": []}}))
            before[stale] = entrypoint._report_file_state(report_dir)[stale]
            current.write_text(json.dumps({"case_run": {"mode": "local", "runnerSelector": "agent:commit",
                                                         "claims": [
                {"claimId": "S-292.1", "kind": "journey", "status": "FAIL"},
            ]}}))

            entrypoint._bind_release_candidate_reports(report_dir, before, identity,
                                                       runner_exit_code=0, runner_selector="agent:commit",
                                                       installed_release_digest="f" * 64)

            bound = json.loads(current.read_text())
            self.assertEqual(bound["case_run"]["releaseCandidate"], identity)
            self.assertEqual(bound["case_run"]["claims"][0]["status"], "FAIL")
            self.assertEqual(bound["execution"], {"runnerSelector": "agent:commit", "exitCode": 0})
            self.assertEqual(bound["case_run"]["installedReleaseDigest"], "f" * 64)
            self.assertNotIn("releaseCandidate", json.loads(stale.read_text())["case_run"])

    def test_only_registered_noninstalling_runner_can_bind_candidate_without_receipt(self):
        import entrypoint

        identity = {"sourceCommit": "a" * 40, "sourceTree": "e" * 40,
                    "releaseIndexSha256": "b" * 64, "releaseDigest": "f" * 64,
                    "inventorySha256": "c" * 64}
        with tempfile.TemporaryDirectory() as temporary:
            report_dir = Path(temporary)
            current = report_dir / "service-local.json"
            current.write_text(json.dumps({"case_run": {"mode": "local",
                                                          "runnerSelector": "devkit:agent-guidance",
                                                          "claims": []}}))
            before = entrypoint._report_file_state(report_dir)
            current.write_text(json.dumps({"case_run": {"mode": "local",
                                                          "runnerSelector": "devkit:agent-guidance",
                                                          "claims": []}}) + " ")
            entrypoint._bind_release_candidate_reports(
                report_dir, before, identity, runner_exit_code=0,
                runner_selector="devkit:agent-guidance", installed_release_digest=None)
            bound = json.loads(current.read_text())
            self.assertEqual(bound["case_run"]["releaseCandidate"], identity)
            self.assertNotIn("installedReleaseDigest", bound["case_run"])

            before = entrypoint._report_file_state(report_dir)
            current.write_text(json.dumps({"case_run": {"mode": "local", "runnerSelector": "agent:commit",
                                                          "claims": []}}) + "  ")
            with self.assertRaisesRegex(ValueError, "did not snapshot the installed receipt"):
                entrypoint._bind_release_candidate_reports(
                    report_dir, before, identity, runner_exit_code=0,
                    runner_selector="agent:commit", installed_release_digest=None)

    def test_failed_installing_runner_binds_failure_report_without_receipt(self):
        import entrypoint

        identity = {"sourceCommit": "a" * 40, "sourceTree": "e" * 40,
                    "releaseIndexSha256": "b" * 64, "releaseDigest": "f" * 64,
                    "inventorySha256": "c" * 64}
        with tempfile.TemporaryDirectory() as temporary:
            report_dir = Path(temporary)
            current = report_dir / "service-local.json"
            current.write_text(json.dumps({"case_run": {"mode": "local",
                                                          "runnerSelector": "service-local:explore",
                                                          "claims": []}}))
            before = entrypoint._report_file_state(report_dir)
            current.write_text(json.dumps({
                "case_run": {
                    "mode": "local",
                    "runnerSelector": "service-local:explore",
                    "claims": [{"claimId": "PC-001.17", "kind": "journey", "status": "FAIL"}],
                }
            }))
            entrypoint._bind_release_candidate_reports(
                report_dir, before, identity, runner_exit_code=1,
                runner_selector="service-local:explore", installed_release_digest=None)
            bound = json.loads(current.read_text())
            self.assertEqual(bound["case_run"]["releaseCandidate"], identity)
            self.assertEqual(bound["execution"], {"runnerSelector": "service-local:explore", "exitCode": 1})
            self.assertNotIn("installedReleaseDigest", bound["case_run"])


class ReleaseCandidateMatrixCommandTests(unittest.TestCase):
    @staticmethod
    def candidate(root: Path):
        from candidate_provenance import create_manifest, INDEX_RELATIVE, MANIFEST_RELATIVE

        candidate_root = root / "candidate"
        index = candidate_root / INDEX_RELATIVE
        index.parent.mkdir(parents=True)
        index.write_text(json.dumps({"digest": "f" * 64}), encoding="utf-8")
        (candidate_root / "e2e/packages").mkdir(parents=True)
        (candidate_root / "e2e/packages/candidate.tgz").write_bytes(b"package")
        (candidate_root / "tools/kb-devkit").mkdir(parents=True)
        (candidate_root / "tools/kb-devkit/kb-devkit").write_bytes(b"devkit")
        source_commit, source_tree = "a" * 40, "e" * 40
        manifest = create_manifest(candidate_root, source_commit, source_tree)
        (candidate_root / MANIFEST_RELATIVE).write_text(json.dumps(manifest), encoding="utf-8")
        return candidate_root, index, manifest, source_commit, source_tree

    @staticmethod
    def report(os_name: str, manifest: dict) -> dict:
        selector = "agent:commit"
        report = {
            "schema": "kb.service-journey/v1", "status": "PASS",
            "steps": [{"cases": ["S-999.1"], "status": "PASS"}],
            "execution": {"runnerSelector": selector, "exitCode": 0},
            "case_run": {
                "mode": "local", "schema": "kb.qa-case-run/v2", "runnerSelector": selector,
                "runId": f"{os_name}-fixture-run",
                "profile": {"os": os_name},
                "releaseCandidate": {
                    "sourceCommit": manifest["sourceCommit"], "sourceTree": manifest["sourceTree"],
                    "releaseIndexSha256": manifest["releaseIndexSha256"],
                    "releaseDigest": manifest["releaseDigest"],
                    "inventorySha256": manifest["inventorySha256"],
                },
                "installedReleaseDigest": manifest["releaseDigest"],
                "claims": [{"claimId": "S-999.1", "kind": "journey", "status": "PASS"}],
            },
        }
        if os_name == "darwin":
            report["nativeExecution"] = {
                "runnerSelector": selector, "exitCode": 0, "runId": "fixture-run",
            }
        return report

    def test_release_matrix_command_uses_case_catalog_and_exact_candidate_digest(self):
        from validate_release_candidate_matrix import validate

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            catalog = root / "cases"
            reports = root / "reports"
            catalog.mkdir()
            reports.mkdir()
            (catalog / "S-999-release.md").write_text(
                "---\nid: S-999\ntitle: Release fixture\nstatus: active\nrelease: true\nmodes: [local]\n---\n"
                "| S-999.1 | Installed Journey | PASS |\n"
            )
            (catalog / "S-998-secured.md").write_text(
                "---\nid: S-998\ntitle: Secured fixture\nstatus: active\nrelease: true\nmodes: [secured]\n---\n"
                "| S-998.1 | Secured Journey | PASS |\n"
            )
            candidate_root, index, manifest, source_commit, source_tree = self.candidate(root)
            for os_name in ("linux", "darwin"):
                name = ("service-linux.json" if os_name == "linux"
                        else "service-local-native-macos-agent-commit-fixture-run.json")
                (reports / name).write_text(json.dumps(self.report(os_name, manifest)))
            native_report = reports / "service-local-native-macos-agent-commit-fixture-run.json"
            execution_dir = reports / "native/macos/fixture"
            execution_dir.mkdir(parents=True)
            execution_path = execution_dir / "native-execution.json"
            execution_path.write_text(json.dumps({
                "schema": "kb.journey-native-execution/v1", "runId": "fixture-run", "status": "PASS",
                "sourceCommit": source_commit, "sourceTree": source_tree,
                "releaseIndexSha256": manifest["releaseIndexSha256"],
                "releaseDigest": manifest["releaseDigest"],
                "inventorySha256": manifest["inventorySha256"],
                "runners": [{"runnerSelector": "agent:commit", "exitCode": 0, "reports": [{
                    "path": native_report.relative_to(reports).as_posix(),
                    "sha256": hashlib.sha256(native_report.read_bytes()).hexdigest(),
                }]}],
            }))

            self.assertEqual(validate(
                report_dir=reports, catalog=catalog, release_index=index,
                source_commit=source_commit, source_tree=source_tree, candidate_root=candidate_root,
            ), [])
            execution = json.loads(execution_path.read_text())
            execution["runners"][0]["exitCode"] = False
            execution_path.write_text(json.dumps(execution))
            problems = validate(
                report_dir=reports, catalog=catalog, release_index=index,
                source_commit=source_commit, source_tree=source_tree, candidate_root=candidate_root,
            )
            self.assertTrue(any("exited False" in problem for problem in problems), problems)

    def test_release_matrix_collects_same_named_selector_reports_from_linux_and_macos_scopes(self):
        from validate_release_candidate_matrix import load_reports

        with tempfile.TemporaryDirectory() as temporary:
            reports = Path(temporary)
            linux_agent = reports / "service-journey-results-ubuntu-agent-explore"
            linux_service = reports / "service-journey-results-ubuntu-service-local-explore"
            macos = reports / "native/macos/commit/index/run"
            for directory in (linux_agent, linux_service, macos):
                directory.mkdir(parents=True)
            duplicate_name = "installer-case-local-agent-explore-default.json"
            agent = self.report("linux", {"sourceCommit": "a" * 40, "sourceTree": "e" * 40,
                                           "releaseIndexSha256": "1" * 64,
                                           "releaseDigest": "2" * 64, "inventorySha256": "3" * 64})
            agent["case_run"]["runnerSelector"] = "agent:explore"
            agent["execution"]["runnerSelector"] = "agent:explore"
            service = json.loads(json.dumps(agent))
            service["case_run"]["runnerSelector"] = "service-local:explore"
            service["execution"]["runnerSelector"] = "service-local:explore"
            darwin = json.loads(json.dumps(agent))
            darwin["case_run"]["profile"]["os"] = "darwin"
            (linux_agent / duplicate_name).write_text(json.dumps(agent), encoding="utf-8")
            (linux_service / duplicate_name).write_text(json.dumps(service), encoding="utf-8")
            (macos / "installer-case-local-native-macos-agent-explore-run.json").write_text(
                json.dumps(darwin), encoding="utf-8")

            collected, problems = load_reports(reports)

            self.assertEqual(problems, [])
            self.assertEqual(len(collected), 3)
            identities = {(item["case_run"]["runnerSelector"], item["case_run"]["profile"]["os"])
                          for item in collected}
            self.assertEqual(identities, {
                ("agent:explore", "linux"), ("service-local:explore", "linux"),
                ("agent:explore", "darwin"),
            })

    def test_release_matrix_command_rejects_missing_os_claim_evidence(self):
        from validate_release_candidate_matrix import validate

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            catalog = root / "cases"
            reports = root / "reports"
            catalog.mkdir()
            reports.mkdir()
            (catalog / "S-999-release.md").write_text(
                "---\nid: S-999\ntitle: Release fixture\nstatus: active\nrelease: true\nmodes: [local]\n---\n"
                "| S-999.1 | Installed Journey | PASS |\n"
            )
            candidate_root, index, manifest, source_commit, source_tree = self.candidate(root)
            (reports / "service-linux.json").write_text(
                json.dumps(self.report("linux", manifest)))
            problems = validate(report_dir=reports, catalog=catalog, release_index=index,
                                source_commit=source_commit, source_tree=source_tree,
                                candidate_root=candidate_root)
            self.assertTrue(any("darwin" in problem.lower() for problem in problems), problems)
            self.assertTrue(any("S-999.1" in problem for problem in problems), problems)


class CleanInstallCaseEvidenceTests(unittest.TestCase):
    def test_profile_uses_observed_node_major_and_cli_surface(self):
        with patch("journey_evidence.platform.system", return_value="Linux"), \
             patch("journey_evidence.probe_harness_command") as probe:
            probe.return_value.stdout = "v24.1.0\n"
            self.assertEqual(clean_install_evidence_profile(), {
                "os": "linux", "runtime": "node-24", "surface": "cli",
            })
            probe.assert_called_once_with(["node", "--version"], timeout=5)

    def test_clean_install_evidence_attaches_to_journey_claim_only(self):
        case_run = {
            "mode": "local",
            "claims": [
                {"claimId": "PC-001.2", "kind": "e2e", "status": "FAIL"},
                {"claimId": "PC-001.2", "kind": "journey", "status": "PASS"},
            ],
        }

        result = apply_clean_install_case_evidence(
            case_run, [{"name": "candidate provenance", "status": "PASS"}], claim_id="PC-001.2",
            profile={"runner": "service-local:explore"}, candidate_digest="a" * 64,
            candidate_verified=True, artifacts={"configRef": "config.jsonc"},
        )

        self.assertEqual(result["claims"], [
            {"claimId": "PC-001.2", "kind": "e2e", "status": "FAIL"},
            {"claimId": "PC-001.2", "kind": "journey", "status": "PASS",
             "configRef": "config.jsonc"},
        ])

    # case: S-315.2
    def test_real_journey_invocation_and_platform_config_symlink_are_captured(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            report_root = root / "run-record"
            report_root.mkdir()
            platform_root = root / "platform"
            config_target = platform_root / "state" / "kb.config.jsonc"
            config_target.parent.mkdir(parents=True)
            config_target.write_text(
                '{\n// installed config\n"databaseUrl":"redis://journey:p%40ss@cache.internal:6379/0",\n}\n'
            )
            config_link = platform_root / "current" / ".kb" / "kb.config.jsonc"
            config_link.parent.mkdir(parents=True)
            config_link.symlink_to(Path("../../state/kb.config.jsonc"))

            Journey.reset_run_registry()
            journey = Journey("local", "installer-local")
            provenance = journey.step(
                "candidate provenance", "journey.orchestration", lambda: None,
                details=lambda: {"candidateCommit": "source-commit"},
            )
            evidence_run_id = "installer-local-attempt-one"
            attempt_root = report_root / "qa-attempts" / evidence_run_id
            with invocations.invocation_context(report_root=attempt_root, step_id="PC-001.2"):
                command = invocations.run_command(
                    [sys.executable, "-c", "print('install complete redis://journey:p%40ss@cache.internal:6379/0')"],
                    cwd=root,
                    env={"KB_JOURNEY_HOME_LABEL": "main"},
                    timeout=10,
                )
            journey.step("clean install leaves a running host", "platform.install",
                          lambda: None if command.returncode == 0 else "installer failed",
                          cases=["PC-001.2"])
            case_run = journey.result().__dict__["case_run"]
            digest = "a" * 64
            artifacts = capture_clean_install_artifacts(
                report_root=report_root, run_id=evidence_run_id, claim_id="PC-001.2",
                config_path=config_link, installation_root=platform_root,
                invocation_log_path=attempt_root / "invocations" / "calls.jsonl",
            )
            result = apply_clean_install_case_evidence(
                case_run, journey.result().__dict__["steps"], claim_id="PC-001.2",
                profile={"os": "linux-x64", "runner": "service-local:explore"},
                candidate_digest=digest, candidate_verified=provenance.status == "PASS",
                artifacts=artifacts, evidence_run_id=evidence_run_id,
            )

            self.assertEqual(result["schema"], "kb.qa-case-run/v3")
            self.assertEqual(result["candidateId"], f"sha256:{digest}")
            claim = result["claims"][0]
            self.assertEqual(claim["status"], "PASS")
            self.assertEqual(claim["configDigest"], hashlib.sha256((report_root / claim["configRef"]).read_bytes()).hexdigest())
            self.assertEqual(claim["logDigest"], hashlib.sha256((report_root / claim["logRef"]).read_bytes()).hexdigest())
            config_contents = (report_root / claim["configRef"]).read_text()
            log_contents = (report_root / claim["logRef"]).read_text()
            self.assertIn("[REDACTED]@cache.internal", config_contents)
            self.assertIn("[REDACTED]@cache.internal", log_contents)
            self.assertNotIn("p%40ss", config_contents + log_contents)
            self.assertIn("install complete", log_contents)

    # case: S-315.2
    def test_successive_attempts_keep_candidate_profile_and_step_logs_separate(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            report_root = root / "run-record"
            report_root.mkdir()
            platform_root = root / "platform"
            config_target = platform_root / "state" / "kb.config.jsonc"
            config_target.parent.mkdir(parents=True)
            config_link = platform_root / "current" / ".kb" / "kb.config.jsonc"
            config_link.parent.mkdir(parents=True)
            config_link.symlink_to(Path("../../state/kb.config.jsonc"))
            results = []

            for suffix, output, profile, digest in (
                ("one", "first attempt", {"os": "linux-x64", "runner": "service-local:explore"}, "1" * 64),
                ("two", "second attempt", {"os": "linux-arm64", "runner": "service-secured:explore"}, "2" * 64),
            ):
                config_target.write_text(json.dumps({"attempt": suffix, "port": 4000}) + "\n")
                Journey.reset_run_registry()
                journey = Journey("local", "installer-local")
                provenance = journey.step("candidate provenance", "journey.orchestration", lambda: None)
                evidence_run_id = f"installer-local-{suffix}"
                attempt_root = report_root / "qa-attempts" / evidence_run_id
                with invocations.invocation_context(report_root=attempt_root, step_id="PC-001.2"):
                    command = invocations.run_command(
                        [sys.executable, "-c", f"print({output!r})"], cwd=root,
                        env={"KB_JOURNEY_HOME_LABEL": "main"}, timeout=10,
                    )
                journey.step("clean install leaves a running host", "platform.install",
                              lambda: None if command.returncode == 0 else "installer failed",
                              cases=["PC-001.2"])
                case_run = journey.result().__dict__["case_run"]
                artifacts = capture_clean_install_artifacts(
                    report_root=report_root, run_id=evidence_run_id, claim_id="PC-001.2",
                    config_path=config_link, installation_root=platform_root,
                    invocation_log_path=attempt_root / "invocations" / "calls.jsonl",
                )
                results.append((apply_clean_install_case_evidence(
                    case_run, journey.result().__dict__["steps"], claim_id="PC-001.2", profile=profile,
                    candidate_digest=digest, candidate_verified=provenance.status == "PASS",
                    artifacts=artifacts, evidence_run_id=evidence_run_id,
                ), report_root))

            first, second = results
            self.assertNotEqual(first[0]["runId"], second[0]["runId"])
            self.assertEqual(first[0]["candidateId"], f"sha256:{'1' * 64}")
            self.assertEqual(second[0]["candidateId"], f"sha256:{'2' * 64}")
            self.assertNotEqual(first[0]["profile"], second[0]["profile"])
            first_claim, second_claim = first[0]["claims"][0], second[0]["claims"][0]
            first_log = (first[1] / first_claim["logRef"]).read_text()
            second_log = (second[1] / second_claim["logRef"]).read_text()
            first_config = (first[1] / first_claim["configRef"]).read_text()
            second_config = (second[1] / second_claim["configRef"]).read_text()
            self.assertIn("first attempt", first_log)
            self.assertNotIn("second attempt", first_log)
            self.assertIn("second attempt", second_log)
            self.assertNotIn("first attempt", second_log)
            self.assertIn('"attempt": "one"', first_config)
            self.assertIn('"attempt": "two"', second_config)
            self.assertNotEqual(first_claim["logRef"], second_claim["logRef"])
            self.assertNotEqual(first_claim["configRef"], second_claim["configRef"])

    # case: S-315.2
    def test_failed_provenance_and_invalid_utf8_log_never_make_valid_candidate(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            report_root = root / "run-record"
            report_root.mkdir()
            evidence_run_id = "installer-failed-attempt"
            attempt_root = report_root / "qa-attempts" / evidence_run_id
            calls = attempt_root / "invocations" / "calls.jsonl"
            calls.parent.mkdir(parents=True)
            calls.write_bytes(b'{"step_id":"PC-001.2","stdout":"invalid \xff byte"}\n')
            case_run = {
                "schema": "kb.qa-case-run/v2", "runId": "installer-failed", "mode": "local",
                "claims": [{"claimId": "PC-001.2", "kind": "journey", "status": "FAIL"}],
            }
            steps = [{"name": "candidate provenance", "status": "FAIL", "details": {"candidateCommit": "mismatch"}}]
            artifacts = capture_clean_install_artifacts(
                report_root=report_root, run_id=evidence_run_id, claim_id="PC-001.2",
                config_path=root / "missing-config", installation_root=root,
                invocation_log_path=calls,
            )
            result = apply_clean_install_case_evidence(
                case_run, steps, claim_id="PC-001.2", profile={}, candidate_digest="b" * 64,
                candidate_verified=False, artifacts=artifacts, evidence_run_id=evidence_run_id,
            )

            self.assertEqual(result["claims"][0]["status"], "FAIL")
            self.assertNotIn("candidateId", result)
            self.assertNotIn("configRef", result["claims"][0])
            self.assertIn("logRef", result["claims"][0])
            self.assertIn("\ufffd", (report_root / result["claims"][0]["logRef"]).read_text())

    # case: S-315.2
    def test_targeted_case_run_keeps_selection_in_generated_scoreboard(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            reports = root / "reports"
            catalog = root / "catalog"
            reports.mkdir()
            catalog.mkdir()
            (catalog / "PC-001-clean-install.md").write_text(
                "---\nid: PC-001\ntitle: Clean install\nstatus: active\nrelease: false\n"
                "modes: [local]\n---\n"
                "| PC-001.1 | First observable result | expected result |\n"
                "| PC-001.2 | Install is running | expected result |\n",
                encoding="utf-8",
            )
            case_run = {
                "schema": "kb.qa-case-run/v2", "runId": "targeted-install", "mode": "local",
                "selection": ["PC-001.2"], "selectedClaims": ["PC-001.2"],
                "claims": [
                    {"claimId": "PC-001.1", "kind": "journey", "status": "PASS"},
                    {"claimId": "PC-001.2", "kind": "journey", "status": "PASS"},
                ],
            }
            result = apply_clean_install_case_evidence(
                case_run, [{"name": "candidate provenance", "status": "PASS"}], claim_id="PC-001.2",
                profile={}, candidate_digest=None, candidate_verified=False,
                artifacts={}, evidence_run_id="targeted-install",
            )
            (reports / "installer-case-local-agent-commit-default.json").write_text(
                json.dumps({"case_run": result, "steps": []}), encoding="utf-8",
            )

            scoreboard = build_scoreboard(reports, catalog, ["local"])

            self.assertEqual(scoreboard["selection"], ["PC-001.2"])
            pc_case = next(item for item in scoreboard["cases"] if item["id"] == "PC-001")
            self.assertEqual(pc_case["claimedCount"], 0)


if __name__ == "__main__":
    unittest.main()
