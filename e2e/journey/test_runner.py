from __future__ import annotations

import importlib
import base64
import io
import json
import os
import subprocess
import ast
import shutil
import sys
import tempfile
import textwrap
import unittest
from contextlib import ExitStack, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import jsonl
from service_steps import FlowGraph, Journey
from journey_selection import JourneySelection, read_journey_selection
from invocations import (catalogued_error_hint, catalogued_error_message,
                         read_kb_create_cli_result)
from test_catalog_exit_status import catalogued_exit
from installer_case_steps import (commit_marketplace_install_record,
                                  first_admin_credential_disclosed_once,
                                  requested_commit_marketplace_install_satisfied)
import runner
from runner import (REGISTRY, _healthy_workflow_run_detail, marketplace_install_flags,
                    read_apply_result, registry_gateway_url_from_plan, registry_install_config,
                    studio_analytics_fixture_environment, journey_component_install_args)
import journey_resources


class KbCreateApplyEnvelopeTests(unittest.TestCase):
    # case: PC-001.2
    def test_apply_reads_single_result_envelope_and_keeps_first_admin(self):
        payload = {"operation": "apply", "firstAdmin": {
            "state": "disclosed", "email": "admin@example.test", "password": "one-time"}}
        result = subprocess.CompletedProcess(
            ["kb-create", "apply", "--json"], 0,
            json.dumps({"ok": True, "data": payload}), "")

        envelope, data = read_apply_result(result)

        self.assertEqual(envelope["data"], payload)
        self.assertEqual(data["firstAdmin"]["password"], "one-time")
        self.assertEqual(data["firstAdmin"]["state"], "disclosed")

    def test_install_stream_reader_still_accepts_jsonl_result(self):
        output = "\n".join([
            json.dumps({"ok": True, "data": {"message": "installing"}}),
            json.dumps({"ok": True, "data": {"operation": "install"},
                        "meta": {"stream": {"result": True}}}),
            json.dumps({"ok": True, "data": None,
                        "meta": {"stream": {"terminal": True, "exitCode": 0}}}),
        ])
        result = subprocess.CompletedProcess(["kb-create", "install", "--json"], 0, output, "")

        envelope = read_kb_create_cli_result("install", result)

        self.assertEqual(envelope["data"]["operation"], "install")


class InstallFailureDiagnosticOrderingTests(unittest.TestCase):
    def test_failed_install_output_is_persisted_before_decode_and_survives_cleanup(self):
        secret = "journey-generated-password-sentinel-12345"
        with tempfile.TemporaryDirectory(prefix="journey-install-output-order-") as temporary:
            root = Path(temporary)
            home = root / "home"
            home.mkdir()
            attempt = root / "reports" / "qa-attempts" / "install-run"
            env = dict(os.environ)
            env["KB_JOURNEY_ADMIN_PASSWORD"] = secret
            child_code = (
                "import sys; "
                "sys.stdout.write('install stdout without UX envelope\\n'); "
                f"sys.stderr.write('install stderr; KB_JOURNEY_ADMIN_PASSWORD={secret}\\n'); "
                "sys.exit(1)"
            )

            with patch.object(runner, "_sample_pnpm_rss_for_run"):
                with runner.invocation_context(step_id="PC-001.2", report_root=attempt):
                    result, _elapsed = runner.run([sys.executable, "-c", child_code], env=env)
                    calls = attempt / "invocations" / "calls.jsonl"
                    self.assertTrue(calls.is_file(), "run() must persist output before returning to envelope decoding")
                    early_output = attempt / "invocations" / "failed-command-output.jsonl"
                    self.assertTrue(early_output.is_file(), "failed output must be checkpointed before validation")
                    row = jsonl.read_jsonl(calls)[0].value
                    self.assertIn("install stdout without UX envelope", row["stdout"])
                    self.assertIn("install stderr", row["stderr"])
                    self.assertNotIn(secret, calls.read_text(encoding="utf-8"))
                    with patch.object(runner, "FIRST_FAILURE", ""):
                        self.assertTrue(runner.handle_json_install_failure("install", result))

            with patch.object(runner, "HOME", home), \
                    patch.object(runner, "BASE_ENV", {"HOME": str(home)}), \
                    patch.object(runner, "ACTIVE_OUTER_GRAPH", None), \
                    patch.object(runner, "preserved_fixture_roots", return_value=set()):
                runner.cleanup()
            self.assertTrue(calls.is_file(), "runner cleanup must not remove diagnostics beside its reports")
            exported = root / "reports" / "install-failure-diagnostics" / "diagnostics.json"
            from export_install_diagnostics import export_install_diagnostics
            export_install_diagnostics(root / "reports", exported)
            evidence = json.loads(exported.read_text(encoding="utf-8"))
            exported_rendered = exported.read_text(encoding="utf-8")

        self.assertIn("install stderr", evidence["attempts"][0]["invocations"][0]["stderr"])
        self.assertNotIn(secret, exported_rendered)


class HealthyWorkflowRunLookupTests(unittest.TestCase):
    def test_missing_run_is_treated_as_pending(self):
        result = subprocess.CompletedProcess(
            ["kb", "workflow", "runs", "view"], 1,
            json.dumps({"ok": False, "error": {
                "code": "KB_RUNTIME_WORKFLOW_RUN_NOT_FOUND",
                "message": "Workflow run was not found.",
            }}),
            "",
        )
        self.assertIsNone(_healthy_workflow_run_detail(result))

    def test_terminal_run_returns_payload(self):
        result = subprocess.CompletedProcess(
            ["kb", "workflow", "runs", "view"], 0,
            json.dumps({"ok": True, "data": {"status": "success"}}),
            "",
        )
        self.assertEqual(_healthy_workflow_run_detail(result), {"status": "success"})

    def test_unexpected_error_is_not_reclassified_as_pending(self):
        result = subprocess.CompletedProcess(
            ["kb", "workflow", "runs", "view"], 1,
            json.dumps({"ok": False, "error": {
                "code": "KB_RUNTIME_WORKFLOW_UNAVAILABLE",
                "message": "Workflow service is unavailable.",
            }}),
            "",
        )
        with self.assertRaisesRegex(ValueError, "KB_RUNTIME_WORKFLOW_UNAVAILABLE"):
            _healthy_workflow_run_detail(result)


class StudioAnalyticsFixtureEnvironmentTests(unittest.TestCase):
    def test_event_fixture_does_not_require_optional_model_usage(self):
        fixture = {"eventType": "case.analytics.persist", "source": "case-fixture",
                   "eventId": "event-123"}

        self.assertEqual(studio_analytics_fixture_environment(fixture), {
            "KB_STUDIO_ANALYTICS_EVENT_TYPE": "case.analytics.persist",
            "KB_STUDIO_ANALYTICS_SOURCE": "case-fixture",
            "KB_STUDIO_ANALYTICS_EVENT_ID": "event-123",
        })
        self.assertEqual(studio_analytics_fixture_environment({**fixture, "model": "gpt-test"}), {
            "KB_STUDIO_ANALYTICS_EVENT_TYPE": "case.analytics.persist",
            "KB_STUDIO_ANALYTICS_SOURCE": "case-fixture",
            "KB_STUDIO_ANALYTICS_EVENT_ID": "event-123",
            "KB_STUDIO_ANALYTICS_MODEL": "gpt-test",
        })
        self.assertEqual(studio_analytics_fixture_environment({"eventType": "incomplete"}), {})


class StudioBrowserClaimSelectionTests(unittest.TestCase):
    def test_browser_grep_keeps_oauth_claims_in_the_selected_suite(self):
        self.assertEqual(
            runner.studio_browser_grep(["S-347.1", "S-109.2"]),
            r"@S\-347\.1|@S\-109\.2",
        )

    def _journey(self, case_id: str) -> Journey:
        step_name = "Studio analytics overview shows local event totals after restart"
        selection = JourneySelection(
            requested=(case_id,), claims=frozenset({case_id}), owning_steps={step_name: (case_id,)},
            prerequisite_steps=frozenset({"Studio late browser verdict"}),
            prerequisite_flows=frozenset(), capabilities=frozenset({"studio"}),
            runner_selector="service-local:explore", requested_runners="",
            completion_owners={step_name: (case_id,)},
        )
        return Journey("local", f"studio-claim-{case_id}", selection=selection)

    def test_selected_analytics_claims_record_only_their_own_browser_verdict(self):
        journey = self._journey("S-347.1")
        verdict = {"ran": True, "case_results": {"S-347.1": True, "S-347.2": False}}
        claims = runner.selected_studio_claims(
            journey, ["S-347.1", "S-347.2"], selection_active=True)

        self.assertEqual(claims, ["S-347.1"])
        for case_id in claims:
            runner.record_studio_analytics_case_claim(journey, case_id, verdict)

        statuses = {claim["claimId"]: claim["status"]
                    for claim in journey.result().case_run["claims"]}
        self.assertEqual(statuses, {"S-347.1": "PASS"})

    def test_selected_browser_case_without_explicit_pass_fails_instead_of_passing(self):
        journey = self._journey("S-347.2")
        verdict = {"ran": True, "case_results": {"S-347.1": True}}
        claims = runner.selected_studio_claims(
            journey, ["S-347.1", "S-347.2"], selection_active=True)

        self.assertEqual(claims, ["S-347.2"])
        for case_id in claims:
            runner.record_studio_analytics_case_claim(journey, case_id, verdict)

        statuses = {claim["claimId"]: claim["status"]
                    for claim in journey.result().case_run["claims"]}
        self.assertEqual(statuses, {"S-347.2": "FAIL"})

    def test_s122_workflow_list_claim_keeps_its_explicit_browser_pass(self):
        step_name = "Studio workflow run list shows project scope and completion time"
        selection = JourneySelection(
            requested=("S-122.1",), claims=frozenset({"S-122.1"}),
            owning_steps={step_name: ("S-122.1",)},
            prerequisite_steps=frozenset({"Studio late browser verdict"}),
            prerequisite_flows=frozenset(), capabilities=frozenset({"studio"}),
            runner_selector="service-local:explore", requested_runners="",
            completion_owners={step_name: ("S-122.1",)},
        )
        journey = Journey("local", "studio-claim-S-122.1", selection=selection)
        claims = runner.selected_studio_claims(
            journey, ["S-122.1"], selection_active=True)
        self.assertEqual(claims, ["S-122.1"])

        for case_id in claims:
            runner.record_studio_browser_case_claim(
                journey, case_id,
                {"ran": True, "case_results": {"S-122.1": True}})

        statuses = {claim["claimId"]: claim["status"]
                    for claim in journey.result().case_run["claims"]}
        self.assertEqual(statuses, {"S-122.1": "PASS"})

    def test_release_studio_typescript_claims_require_their_playwright_case_results(self):
        cases = ("S-022.1", "S-022.2", "S-022.3", "S-022.4", "S-124.7")
        for case_id in cases:
            with self.subTest(case_id=case_id):
                step_name = {
                    "S-022.1": "Studio greet form marks the name input required",
                    "S-022.2": "Studio starts greet with the submitted name",
                    "S-022.3": "Studio workflow detail shows the successful greet output",
                    "S-022.4": "Studio keeps the greet form open when the name is empty",
                    "S-124.7": "Studio connects an existing project without initializing it",
                }[case_id]
                selection = JourneySelection(
                    requested=(case_id,), claims=frozenset({case_id}),
                    owning_steps={step_name: (case_id,)}, prerequisite_steps=frozenset(),
                    prerequisite_flows=frozenset(), capabilities=frozenset({"studio"}),
                    runner_selector="service-local:explore", requested_runners="",
                    completion_owners={step_name: (case_id,)},
                )
                for case_result, expected in ((True, "PASS"), (False, "FAIL")):
                    journey = Journey("local", f"studio-bridge-{case_id}-{case_result}", selection=selection)
                    runner.record_studio_browser_case_claim(
                        journey, case_id, {"ran": True, "case_results": {case_id: case_result}})
                    rows = [row for row in journey.result().steps if case_id in row["cases"]]
                    self.assertEqual([row["status"] for row in rows], [expected])


class JourneyComponentInstallArgsTests(unittest.TestCase):
    # case: S-120.1
    def test_local_explore_installs_components_used_by_journey_claims(self):
        self.assertEqual(
            journey_component_install_args("service-local:explore", "explore", "local", "default"),
            ["--components", "mcp,studio,workflow"],
        )

    def test_other_runner_profiles_keep_their_component_selection(self):
        for selector, scenario, mode, variant in (
            ("service-secured:explore", "explore", "secured", "secured"),
            ("service-local:explore", "explore", "local", "studio"),
            ("agent:commit", "commit", "local", "default"),
        ):
            with self.subTest(selector=selector, variant=variant):
                self.assertEqual(journey_component_install_args(selector, scenario, mode, variant), [])


class WorkflowHostStateBoundaryTests(unittest.TestCase):
    def test_commit_first_use_claims_select_their_isolated_service_group(self):
        from service_runner import service_selection_groups

        expected = {f"S-350.{step}" for step in range(1, 6)}
        outer = runner.outer_selection_groups()["commit-first-use"]
        service = service_selection_groups(runner_selector="service-local:explore")["commit-first-use"]
        self.assertTrue(expected.issubset(set(outer["cases"])))
        self.assertTrue(expected.issubset(set(service["cases"])))
        self.assertIn("fixtures-installed", service["depends_on"])

    # case: S-120.1
    def test_selected_project_studio_claim_requires_registered_project_and_host(self):
        groups = runner.outer_selection_groups()
        self.assertEqual(
            runner.OUTER_GROUP_DEPENDENCIES["studio-project-dashboard"],
            ("host-running", "project-registered"),
        )
        self.assertIn("S-120.1", groups["studio-project-dashboard"]["cases"])
        selection = JourneySelection(
            requested=("S-120.1",), claims=frozenset({"S-120.1"}), owning_steps={},
            prerequisite_steps=frozenset(), prerequisite_flows=frozenset(), capabilities=frozenset(),
            runner_selector="service-local:explore", requested_runners="",
        )
        journey = Journey("local", "s120-selected-project-selection", selection=selection)
        graph = FlowGraph(journey, runner.OUTER_GROUP_DEPENDENCIES,
                          states={
                              "host-running": {"passed": True, "evidence": "isolated host ready"},
                              "project-registered": {
                                  "passed": True, "evidence": "registered project verified",
                                  "value": {"id": "prj_s120_test", "name": "journey-project"},
                              },
                          },
                          groups=groups)
        calls = []
        status = graph.flow("Studio dashboard with selected project", "studio-project-dashboard", "studio",
                            lambda: calls.append("browser") or None, cases=["S-120.1"])
        self.assertEqual(status, "PASS")
        self.assertEqual(calls, ["browser"])
        self.assertEqual(journey.steps[-1].cases, ["S-120.1"])

    # case: S-262.9
    def test_host_state_is_reprobed_after_a_workflow_failure(self):
        journey = Journey("local", "workflow-boundary-test")
        graph = FlowGraph(journey, {"studio": ("host-running",)})
        graph.invalidate_state("host-running", group="workflow", step="restart",
                               evidence="workflow restart failed")

        def fail_workflow():
            raise RuntimeError("workflow assertion failed")

        with patch.object(runner, "host_running_probe", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "workflow assertion failed"):
                runner.run_workflow_with_host_boundary(
                    graph, env={}, launcher="kb-create", action=fail_workflow)

        self.assertIs(graph.states["host-running"]["passed"], True)
        later_group_ran = []
        outcome = graph.flow("unrelated group", "studio", "studio",
                             lambda: later_group_ran.append(True))
        self.assertEqual(outcome, "PASS")
        self.assertEqual(later_group_ran, [True])

    # case: S-262.9
    def test_unhealthy_host_reprobe_keeps_dependent_flow_blocked(self):
        journey = Journey("local", "workflow-boundary-unhealthy-test")
        graph = FlowGraph(journey, {"studio": ("host-running",)})
        graph.invalidate_state("host-running", group="workflow", step="restart",
                               evidence="workflow restart failed")

        def fail_workflow():
            raise RuntimeError("workflow assertion failed")

        with patch.object(runner, "host_running_probe", return_value="gateway is unhealthy") as probe:
            with self.assertRaisesRegex(RuntimeError, "workflow assertion failed"):
                runner.run_workflow_with_host_boundary(
                    graph, env={}, launcher="kb-create", action=fail_workflow)
        probe.assert_called_once()

        self.assertIs(graph.states["host-running"]["passed"], False)
        later_group_ran = []
        outcome = graph.flow("dependent studio group", "studio", "studio",
                             lambda: later_group_ran.append(True))
        self.assertEqual(outcome, "BLOCKED")
        self.assertEqual(later_group_ran, [])
        self.assertIn("gateway is unhealthy", graph.state_failure("host-running"))


class EmptyProjectStudioFixtureTests(unittest.TestCase):
    def test_selected_project_studio_check_keeps_registered_project_available(self):
        with tempfile.TemporaryDirectory(prefix="journey-registered-studio-") as directory:
            project = Path(directory) / "fresh-project"
            project.mkdir()
            row = {"id": "prj_fixture", "path": str(project.resolve()),
                   "name": "friendly-alias", "status": "active"}
            calls = []

            def execute(args):
                calls.append(args)
                return subprocess.CompletedProcess(args, 0,
                    json.dumps({"ok": True, "data": {"projects": [row]}}), "")

            def browser_check():
                self.assertEqual(len(calls), 1)
                self.assertEqual(calls[0], ["project", "list", "--json"])
                return "selected project dashboard passed"

            result = runner.run_with_registered_project(
                project, "prj_fixture", "friendly-alias", execute, browser_check)

        self.assertEqual(result, "selected project dashboard passed")
        self.assertEqual(calls, [["project", "list", "--json"]])

    def test_selected_project_studio_check_is_blocked_when_project_is_not_registered(self):
        with tempfile.TemporaryDirectory(prefix="journey-missing-studio-project-") as directory:
            project = Path(directory) / "fresh-project"
            project.mkdir()

            def execute(args):
                return subprocess.CompletedProcess(args, 0,
                    json.dumps({"ok": True, "data": {"projects": []}}), "")

            result = runner.run_with_registered_project(
                project, "prj_fixture", "friendly-alias", execute,
                lambda: self.fail("browser check must not run without the selected registered project"))

        self.assertEqual(result, "selected Studio project is not registered and active before the browser check")

    def test_empty_registry_check_restores_selected_project_even_after_browser_failure(self):
        with tempfile.TemporaryDirectory(prefix="journey-empty-studio-") as directory:
            project = Path(directory) / "fresh-project"
            project.mkdir()
            row = {"id": "prj_fixture", "path": str(project.resolve()), "name": "friendly-alias",
                   "status": "active"}
            registered = [row.copy()]
            calls = []

            def execute(args):
                calls.append(tuple(args))
                if args[:3] == ["project", "list", "--json"]:
                    data = {"projects": [item.copy() for item in registered]}
                elif args[:2] == ["project", "remove"]:
                    registered.clear()
                    data = {"project": row.copy()}
                elif args[:2] == ["project", "add"]:
                    added = {"id": row["id"], "path": args[2],
                             "name": args[args.index("--name") + 1], "status": "active"}
                    registered.append(added.copy())
                    data = {"project": added}
                else:
                    self.fail(f"unexpected project command: {args}")
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": data}), "")

            def browser_check():
                self.assertEqual(registered, [])
                return "Playwright verified a non-empty dashboard response"

            result = runner.run_with_empty_project_registry(project, Path(directory), execute, browser_check)

        self.assertEqual(result, "Playwright verified a non-empty dashboard response")
        self.assertEqual([call[1] for call in calls if call[0:2] == ("project", "remove")], ["remove"])
        self.assertEqual([call[1] for call in calls if call[0:2] == ("project", "add")], ["add"])
        self.assertIn(("project", "add", str(project.resolve()), "--json", "--name", "friendly-alias"), calls)
        self.assertEqual(registered[0]["id"], "prj_fixture")
        self.assertEqual(registered[0]["path"], str(project.resolve()))
        self.assertEqual(registered[0]["name"], "friendly-alias")
        self.assertEqual(registered[0]["status"], "active")

    def test_empty_registry_check_restores_project_after_keyboard_interrupt(self):
        with tempfile.TemporaryDirectory(prefix="journey-empty-studio-interrupt-") as directory:
            project = Path(directory) / "fresh-project"
            project.mkdir()
            row = {"id": "prj_fixture", "path": str(project.resolve()), "name": "Alias", "status": "active"}
            registered = [row.copy()]

            def execute(args):
                if args[:3] == ["project", "list", "--json"]:
                    data = {"projects": [item.copy() for item in registered]}
                elif args[:2] == ["project", "remove"]:
                    registered.clear()
                    data = {"project": row.copy()}
                elif args[:2] == ["project", "add"]:
                    added = {"id": row["id"], "path": args[2],
                             "name": args[args.index("--name") + 1], "status": "active"}
                    registered.append(added.copy())
                    data = {"project": added}
                else:
                    self.fail(f"unexpected project command: {args}")
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": data}), "")

            def interrupt_browser():
                self.assertEqual(registered, [])
                raise KeyboardInterrupt()

            with self.assertRaises(KeyboardInterrupt):
                runner.run_with_empty_project_registry(project, Path(directory), execute, interrupt_browser)

        self.assertEqual(registered, [row])


class MarketplaceInstallFlagTests(unittest.TestCase):
    def test_default_lane_passes_npm_mirror_without_registry_credentials(self):
        env = {"HOME": "/tmp/kb-journey-test-home"}

        self.assertEqual(marketplace_install_flags(env), ["--marketplace-npm-url", REGISTRY])

    def test_registry_install_config_keeps_token_reference_anonymous_until_redaction_case(self):
        env = {
            "HOME": "/tmp/kb-journey-test-home",
            "KB_JOURNEY_MARKETPLACE_REGISTRY_URL": "http://registry.test",
            "KB_JOURNEY_MARKETPLACE_PUBLIC_KEY_B64": base64.b64encode(b"public-key").decode(),
        }

        flags = marketplace_install_flags(env)

        self.assertEqual(env["KB_JOURNEY_MARKETPLACE_TOKEN"], "")
        self.assertEqual(env["KB_JOURNEY_MARKETPLACE_PUBLIC_KEY"], "public-key")
        self.assertEqual(flags[:6], [
            "--marketplace-registry-url", "http://registry.test",
            "--marketplace-registry-public-key-env", "KB_JOURNEY_MARKETPLACE_PUBLIC_KEY",
            "--marketplace-registry-token-env", "KB_JOURNEY_MARKETPLACE_TOKEN",
        ])

    # case: S-268.1
    def test_registry_install_source_uses_gateway_route_from_effective_plan_address(self):
        env = {
            "HOME": "/tmp/kb-journey-test-home",
            "KB_JOURNEY_MARKETPLACE_REGISTRY_URL": "http://marketplace-tamper:8081",
            "KB_JOURNEY_MARKETPLACE_PUBLIC_KEY_B64": base64.b64encode(b"public-key").decode(),
        }
        gateway = registry_gateway_url_from_plan({
            "plan": {"host": {"healthUrl": "http://127.0.0.1:4317/health"}},
        })
        flags = marketplace_install_flags(env, gateway_url=gateway)
        self.assertEqual(flags[:2], [
            "--marketplace-registry-url", "http://127.0.0.1:4317/api/v1/marketplace-registry",
        ])

    # case: S-268.1
    def test_install_config_configures_route_and_transport_without_mutating_plan(self):
        plan_data = {
            "plan": {
                "request": {"schema": "kb.create/v2", "marketplaceSources": {"registryUrl": "http://old"}},
            },
        }
        prepared = registry_install_config({
            **plan_data,
            "plan": {**plan_data["plan"], "host": {"healthUrl": "http://127.0.0.1:4317/health"}},
        }, registry_upstream="http://marketplace-tamper:8081")
        self.assertEqual(prepared["marketplaceSources"]["registryUrl"],
                         "http://127.0.0.1:4317/api/v1/marketplace-registry")
        self.assertIn("gateway.internalSecret", prepared["secretInputs"])
        self.assertEqual(prepared["serviceTransportURLs"], {"marketplace-registry": "http://marketplace-tamper:8081"})
        self.assertEqual(prepared["values"]["gateway.marketplaceRegistryRoute"], {
            "serviceId": "marketplace-registry", "prefix": "/api/v1/marketplace-registry", "rewritePrefix": "",
        })
        self.assertNotIn("platform.adapterOptions", prepared["values"])
        self.assertEqual(plan_data["plan"]["request"]["marketplaceSources"]["registryUrl"], "http://old")

    def test_clean_install_requires_the_marketplace_commit_receipt(self):
        self.assertIsNotNone(commit_marketplace_install_record({"marketplaceInstalls": [
            {"spec": "@kb-labs/commit@1.2.3", "id": "@kb-labs/commit", "version": "1.2.3", "source": "registry"},
        ]}))
        self.assertIsNone(commit_marketplace_install_record({"marketplaceInstalls": []}))
        self.assertIsNone(commit_marketplace_install_record({"marketplaceInstalls": [
            {"spec": "@kb-labs/commit", "id": "@kb-labs/other", "primaryKind": "plugin"},
        ]}))

    # case: PC-001.2
    def test_clean_install_accepts_unversioned_requested_marketplace_spec(self):
        receipt = {
            "plan": {"request": {"marketplaceInstallSpecs": ["@kb-labs/commit"]}, "artifacts": []},
            "marketplaceInstalls": [{"spec": "@kb-labs/commit", "id": "@kb-labs/commit",
                                     "version": "2.120.1", "source": "npm"}],
        }
        self.assertTrue(requested_commit_marketplace_install_satisfied(receipt))

    # case: PC-001.2
    def test_clean_install_does_not_require_unrequested_marketplace_receipt(self):
        receipt = {"plan": {"request": {"scenarioId": "custom"}, "artifacts": []}}
        self.assertTrue(requested_commit_marketplace_install_satisfied(receipt))

    # case: PC-001.2
    def test_clean_install_still_requires_receipt_for_requested_commit(self):
        receipt = {
            "plan": {"request": {"marketplaceInstallSpecs": ["@kb-labs/commit"]}, "artifacts": []},
            "marketplaceInstalls": [],
        }
        self.assertFalse(requested_commit_marketplace_install_satisfied(receipt))

    # case: PC-001.2
    def test_clean_install_checks_the_first_admin_disclosure_marker(self):
        self.assertTrue(first_admin_credential_disclosed_once({
            "email": "journey-admin@example.test", "password": "fixture-password", "state": "disclosed",
        }, "result fixture-password"))
        self.assertFalse(first_admin_credential_disclosed_once({
            "email": "journey-admin@example.test", "password": "fixture-password", "state": "previously-disclosed",
        }, "result fixture-password"))
        self.assertFalse(first_admin_credential_disclosed_once({
            "email": "journey-admin@example.test", "password": "fixture-password", "state": "disclosed",
        }, "result fixture-password fixture-password"))


def state_environment_reader_violations(sources: dict[str, str]) -> list[str]:
    """Find internal reads of keys emitted by the child-state exporter."""
    exported_keys = set()
    for filename, source_text in sources.items():
        tree = ast.parse(source_text, filename=filename)
        for exporter in ast.walk(tree):
            if (not isinstance(exporter, ast.FunctionDef)
                    or "export" not in exporter.name or "child_environment" not in exporter.name):
                continue
            for node in ast.walk(exporter):
                if isinstance(node, (ast.Assign, ast.AnnAssign)):
                    targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                    for target in targets:
                        if (isinstance(target, ast.Subscript) and isinstance(target.slice, ast.Constant)
                                and isinstance(target.slice.value, str)
                                and target.slice.value.startswith("KB_JOURNEY_")):
                            exported_keys.add(target.slice.value)
    violations = []
    for filename, source_text in sources.items():
        tree = ast.parse(source_text, filename=filename)
        parents = {child: parent for parent in ast.walk(tree) for child in ast.iter_child_nodes(parent)}
        for node in ast.walk(tree):
            key = None
            if isinstance(node, ast.Subscript) and isinstance(node.ctx, ast.Load):
                key = node.slice.value if isinstance(node.slice, ast.Constant) else None
            elif (isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
                  and node.func.id == "journey_value" and node.args
                  and isinstance(node.args[0], ast.Constant)):
                key = node.args[0].value
            elif (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                  and node.func.attr == "get" and node.args
                  and isinstance(node.args[0], ast.Constant)):
                key = node.args[0].value
            if key not in exported_keys:
                continue
            current = node
            child_import = False
            while current in parents:
                current = parents[current]
                if isinstance(current, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    child_import = (filename == "service_runner.py" and current.name == "main"
                                    and key == "KB_JOURNEY_STATES")
                    break
            if not child_import:
                violations.append(f"{filename}:{node.lineno}: reads exported state key {key}")
    return violations


def throwing_runner_state_read_violations(sources: dict[str, str]) -> list[str]:
    violations = []
    for filename in ("runner.py", "service_runner.py"):
        source_text = sources.get(filename, "")
        tree = ast.parse(source_text, filename=filename)
        for node in ast.walk(tree):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                    and node.func.attr == "state_value"):
                violations.append(f"{filename}:{node.lineno}: runner state reads must use the non-throwing FlowGraph boundary")
    return violations


def state_producer_order_violations(source_text: str, dependencies: dict[str, tuple[str, ...]],
                                    state_producers: dict[str, str]) -> list[str]:
    """Require each runner gate to register a declared missing-state producer first."""
    tree = ast.parse(source_text, filename="runner.py")
    entrypoint = next((node for node in tree.body
                       if isinstance(node, ast.FunctionDef) and node.name == "_main"), None)
    if entrypoint is None:
        return ["runner.py: missing _main entrypoint"]

    producer_lines: dict[str, int] = {}
    for node in ast.walk(entrypoint):
        if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                and node.func.attr == "register_state_producer" and node.args
                and isinstance(node.args[0], ast.Constant)
                and isinstance(node.args[0].value, str)):
            producer_lines[node.args[0].value] = node.lineno

    violations = []
    for node in ast.walk(entrypoint):
        if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                and node.func.attr == "flow" and len(node.args) >= 2
                and isinstance(node.args[1], ast.Constant)
                and isinstance(node.args[1].value, str)):
            continue
        group = node.args[1].value
        for state in dependencies.get(group, ()):
            producer = state_producers.get(state)
            registered_at = producer_lines.get(state)
            if producer is not None and registered_at is not None and node.lineno < registered_at:
                violations.append(
                    f"runner.py:{node.lineno}: gate {group!r} consumes state {state!r} "
                    f"before its {producer!r} producer is scheduled at line {registered_at}")
    return violations


def build_wizard_pty_fixture(binary: Path) -> None:
    module_root = Path(__file__).resolve().parents[2] / "tools" / "kb-create"
    env = dict(os.environ, GOTOOLCHAIN="local")
    result = subprocess.run(
        ["go", "build", "-o", str(binary), "./v2/testsupport/wizard-pty"],
        cwd=module_root,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        raise AssertionError(
            f"could not build wizard PTY fixture from {module_root / 'v2/testsupport/wizard-pty'}: "
            f"{result.stderr.strip() or result.stdout.strip()}"
        )


class RunnerInstallFailureTests(unittest.TestCase):
    def test_install_stream_failure_reports_typed_receipt_error_without_error_text(self):
        runner_module = importlib.import_module("runner")
        records = [
            {"ok": True, "data": {"receipt": {}}, "meta": {"stream": {"result": True}}},
            {"ok": True, "data": None,
             "meta": {"stream": {"terminal": True, "exitCode": 0}}},
        ]
        error = ValueError("sensitive receipt content must not enter the report")

        details = runner_module.install_stream_failure_details(records, error, True)

        self.assertEqual(details, ["receipt_snapshot_error=ValueError"])
        self.assertNotIn("sensitive", " ".join(details))

    def test_cleanup_preserves_failed_fixture_evidence_inside_home(self):
        with tempfile.TemporaryDirectory(prefix="journey-cleanup-preserve-") as temporary:
            home = Path(temporary) / "home"
            home.mkdir()
            preserved = home / "kb-platform"
            partial = preserved / "versions" / "partial"
            partial.mkdir(parents=True)
            owner = preserved / "ownership.json"
            owner.write_text("ownership evidence")
            pid = partial / "host.pid"
            pid.write_text("process evidence")
            disposable = home / "ordinary-fixture"
            disposable.mkdir()
            (disposable / "temporary.txt").write_text("remove me")

            with patch.object(runner, "HOME", home), \
                    patch.object(runner, "ACTIVE_OUTER_GRAPH", None), \
                    patch.object(journey_resources, "PRESERVED_FIXTURE_ROOTS", set()):
                journey_resources.register_preserved_fixture_root(preserved)
                runner.cleanup()

            self.assertTrue(owner.is_file())
            self.assertEqual(pid.read_text(), "process evidence")
            self.assertFalse(disposable.exists())

    def test_installer_command_forwards_input_to_the_shared_command_runner(self):
        runner = importlib.import_module("runner")
        received = {}

        def capture(args, *, env, timeout, input_text):
            received.update(args=args, env=env, timeout=timeout, input_text=input_text)
            return "result", 0.1

        with patch.object(runner, "run", capture):
            result = runner.installer_command(
                ["kb-create", "install"], env={"PATH": "/bin"}, secret="journey-admin-secret",
                input="installer response\n",
            )

        self.assertEqual(result, "result")
        self.assertEqual(received["input_text"], "installer response\n")
        self.assertEqual(received["timeout"], 1200)

    def test_confirmation_hint_preserves_invocation_arguments_and_adds_yes(self):
        runner = importlib.import_module("runner")
        invocation = ["/tmp/bin/kb-create", "uninstall", "--platform-root", "/tmp/a b",
                      "--registry", "http://registry.test:4873", "--json"]
        hint = ("rerun `'kb-create' 'uninstall' '--platform-root' '/tmp/a b' '--registry' "
                "'http://registry.test:4873' '--json' '--yes'`")

        self.assertTrue(runner.confirmation_hint_matches_invocation(hint, invocation))
        self.assertFalse(runner.confirmation_hint_matches_invocation(
            hint.replace("/tmp/a b", "/tmp/other"), invocation))

    def test_main_rejects_missing_or_malformed_ownership_before_running_steps(self):
        from journey_selection import JourneySelectionError
        runner = importlib.import_module("runner")
        valid = {
            "KB_JOURNEY_CASES": "S-100.1",
            "KB_JOURNEY_SELECTED_STEPS": "S-100.1",
            "KB_JOURNEY_SELECTED_CAPABILITIES": "auth.accounts",
            "KB_JOURNEY_PREREQUISITE_STEPS": "[]",
            "KB_JOURNEY_PREREQUISITE_FLOWS": "[]",
            "KB_JOURNEY_RUNNER_SELECTOR": "service-secured:explore",
        }
        invalid_owners = (
            (None, r"KB_JOURNEY_SELECTED_OWNING_STEPS is missing"),
            ("[]", r"KB_JOURNEY_SELECTED_OWNING_STEPS must be a JSON object"),
            ('{"rollback scan":"S-100.1"}', r"values must be non-empty arrays of claim IDs"),
        )
        for owner_value, message in invalid_owners:
            with self.subTest(owner_value=owner_value), patch.dict(os.environ, valid, clear=True):
                if owner_value is not None:
                    os.environ["KB_JOURNEY_SELECTED_OWNING_STEPS"] = owner_value
                Journey.reset_run_registry()
                with patch.object(runner, "run", side_effect=AssertionError("step ran before validation")):
                    with self.assertRaisesRegex(JourneySelectionError, message):
                        runner.main()
                self.assertEqual(Journey.run_instances(), ())

    def test_container_entry_records_selection_boundary_failure_before_dispatch(self):
        import entrypoint
        with tempfile.TemporaryDirectory(prefix="journey-missing-selection-owner-") as temporary:
            summary = Path(temporary) / "journey-summary.md"
            with patch.dict(os.environ, {
                    "HOME": temporary,
                    "KB_JOURNEY_CASES": "S-100.1",
                    "KB_JOURNEY_SELECTED_STEPS": "S-100.1",
                    "KB_JOURNEY_SELECTED_CAPABILITIES": "auth.accounts",
                    "KB_JOURNEY_PREREQUISITE_STEPS": "[]",
                    "KB_JOURNEY_PREREQUISITE_FLOWS": "[]",
                    "KB_JOURNEY_RUNNER_SELECTOR": "service-secured:explore",
                    "KB_JOURNEY_VARIANT": "secured",
                    "KB_JOURNEY_SUMMARY": str(summary),
            }, clear=True), patch("entrypoint.run_runner") as dispatch:
                code = entrypoint.main()
            self.assertEqual(code, 1)
            dispatch.assert_not_called()
            report = json.loads((Path(temporary) / "service-secured.json").read_text())
            self.assertEqual(report["status"], "FAIL")
            self.assertIn("KB_JOURNEY_SELECTED_OWNING_STEPS", report["first_failure"]["message"])

    def test_ordered_prompt_responder_consumes_only_the_next_ready_prompt(self):
        runner = importlib.import_module("runner")
        responder = runner.OrderedPromptResponder([
            (r"Project directory", "/tmp/project"),
            (r"Scenario", "commit"),
            (r"Platform channel", "stable"),
        ])
        transcript = "Project directory (press Enter to install without a project): "
        self.assertEqual(responder(transcript), "/tmp/project\n")
        transcript += "\nScenario [commit, custom, explore, plugin-author, release] (default explore): "
        self.assertEqual(responder(transcript), "commit\n")
        transcript += "\nPlatform channel [stable] (default stable): "
        self.assertEqual(responder(transcript), "stable\n")
        responder.finish(transcript)

    def test_ordered_prompt_responder_reports_expected_prompt_never_shown(self):
        runner = importlib.import_module("runner")
        responder = runner.OrderedPromptResponder([
            (r"Project directory", "/tmp/project"),
            (r"Scenario", ""),
            (r"Platform channel", "stable"),
        ])
        transcript = "Project directory: "
        self.assertEqual(responder(transcript), "/tmp/project\n")
        progress = transcript + "\nScenario [commit, custom, explore]: "
        self.assertEqual(responder(progress), "\n")
        progress += "\nApplying installation…\n"
        with self.assertRaisesRegex(
                RuntimeError,
                r"installer exited before expected prompt 'Platform channel'.*Applying installation"):
            responder.finish(progress)

    def test_ordered_prompt_responder_rejects_unexpected_prompt_between_expected_prompts(self):
        runner = importlib.import_module("runner")
        responder = runner.OrderedPromptResponder([
            (r"Project directory", "/tmp/project"),
            (r"Scenario", ""),
            (r"Platform channel", "stable"),
        ])
        first = "Project directory: "
        self.assertEqual(responder(first), "/tmp/project\n")
        with self.assertRaisesRegex(
                RuntimeError,
                r"unexpected wizard prompt.*Choose access mode.*expected prompt 'Scenario'"):
            responder(first + "\rChoose access mode: ")

    def test_ordered_prompt_responder_rejects_prompt_after_all_answers(self):
        runner = importlib.import_module("runner")
        responder = runner.OrderedPromptResponder([(r"Project directory", "/tmp/project")])
        prompt = "Project directory: "
        self.assertEqual(responder(prompt), "/tmp/project\n")
        with self.assertRaisesRegex(RuntimeError, r"unexpected wizard prompt.*Choose access mode.*no prompt was expected"):
            responder(prompt + "Applying installation…\nChoose access mode: ")

    def test_ordered_prompt_responder_handles_split_prompt_and_carriage_return_redraw(self):
        runner = importlib.import_module("runner")
        responder = runner.OrderedPromptResponder([(r"Project directory", "/tmp/project")])
        fragments = ["Downloading? 50%\rProject dire", "ctory (press Enter to install without a project): "]
        transcript = "".join(fragments)
        self.assertEqual(responder(transcript), "/tmp/project\n")
        self.assertEqual(
            responder._normalize_redraws("Applying installation…\r\nChoose access mode: "),
            "Applying installation…\nChoose access mode:",
        )

    def test_pty_install_answers_the_optional_components_prompt_before_installing(self):
        runner_module = importlib.import_module("runner")
        for access_mode, expected in (
                ("local", [str(runner_module.PROJECT), "commit", "stable", "", "local"]),
                ("secured", [str(runner_module.PROJECT), "commit", "stable", "", "secured",
                             "journey-admin@example.test", "journey", "JourneyPassw0rd!",
                             "JourneyPassw0rd!"])):
            with self.subTest(access_mode=access_mode):
                answers = []
                def fake_pty(command, *, on_read_ready, **_kwargs):
                    transcript = ""
                    prompts = ["Project directory: ", "Scenario: ", "Platform channel: ",
                               "Optional components: ", "Studio access: "]
                    if access_mode == "secured":
                        prompts.extend(["Admin email: ", "Admin tenant: ", "Admin password: ",
                                        "Confirm admin password: "])
                    for prompt in prompts:
                        transcript += prompt
                        answers.append(on_read_ready(transcript))
                    transcript += "Applying installation…\n"
                    return subprocess.CompletedProcess(command, 0, transcript, ""), 1.0

                with patch.object(runner_module, "run_pty_command", side_effect=fake_pty):
                    code, _output, _duration, _offset = runner_module.pty_install(
                        ["kb-create", "install"], {}, "commit", access_mode)
                self.assertEqual(code, 0)
                self.assertEqual(answers, [value + "\n" for value in expected])

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux procfs is required for PTY read readiness")
    def test_real_pty_adversarial_readiness_uses_complete_prompt_and_answers_once(self):
        runner = importlib.import_module("runner")
        child = r'''import os, sys, termios, threading, time
def line(): return input()
os.write(1, b"Prompt one")
time.sleep(0.03)
os.write(1, b" complete: ")
assert line() == "first-answer"
os.write(1, "\nApplying installation…\n".encode())
for phase in ("Download and verify artifacts / install packages", "Render config", "Start host", "Verify installation"):
    os.write(1, f"  … {phase}\n".encode())
    time.sleep(0.01)
    os.write(1, f"  ✓ {phase} (1ms)\n".encode())
os.write(1, b"Secret: ")
fd = 0
old = termios.tcgetattr(fd)
raw = termios.tcgetattr(fd)
raw[3] &= ~(termios.ECHO | termios.ICANON)
raw[6][termios.VMIN] = 1
raw[6][termios.VTIME] = 0
termios.tcsetattr(fd, termios.TCSANOW, raw)
secret = bytearray()
while True:
    part = os.read(fd, 1)
    if part == b"\n": break
    secret.extend(part)
termios.tcsetattr(fd, termios.TCSANOW, old)
assert secret == b"hidden-answer"
os.write(1, b"\n")
def second_read():
    os.write(1, b"Prompt three: ")
    assert line() == "last-answer"
thread = threading.Thread(target=second_read)
thread.start()
thread.join()
'''
        expectations = [(r"Prompt one complete", "first-answer"),
                        (r"Secret", "hidden-answer"),
                        (r"Prompt three", "last-answer")]
        responder = runner.OrderedPromptResponder(expectations)
        judged = []
        answers = []

        def respond(transcript):
            position = responder.position
            answer = responder(transcript)
            judged.append((expectations[position][0], transcript))
            answers.append(answer)
            return answer

        result, _ = runner.run_pty_command(
            [sys.executable, "-c", child], timeout=10, on_read_ready=respond,
            start_new_session=True,
        )
        responder.finish(result.stdout)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(len(answers), 3)
        self.assertEqual(len({prompt for prompt, _ in judged}), 3)
        for prompt, transcript in judged:
            self.assertIn(prompt, transcript)
        self.assertIn("Applying installation…", result.stdout)
        self.assertIn("  … Download and verify artifacts / install packages", result.stdout)

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux procfs is required for PTY read readiness")
    def test_real_pty_go_wizard_bufio_reader_uses_linux_kernel_readiness(self):
        runner = importlib.import_module("runner")
        expectations = [
            (r"Project directory \(press Enter to install without a project\)", ""),
            (r"Platform channel", "stable"),
            (r"Optional components", ""),
            (r"Studio access", "secured"),
            (r"Admin email: ", "admin@example.test"),
            (r"Admin tenant: ", "acme-team"),
            (r"Admin password: ", ""),
            (r"Session signing secret: ", ""),
        ]
        responder = runner.OrderedPromptResponder(expectations)
        judged = []

        def respond(transcript):
            position = responder.position
            answer = responder(transcript)
            judged.append((expectations[position][0], transcript))
            return answer

        with tempfile.TemporaryDirectory(prefix="journey-go-wizard-") as temporary:
            binary = Path(temporary) / "wizard-pty"
            build_wizard_pty_fixture(binary)
            platform_root = Path(temporary) / "platform"
            result, _ = runner.run_pty_command(
                [str(binary), str(platform_root)], timeout=10, on_read_ready=respond,
                start_new_session=True,
            )
        responder.finish(result.stdout)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("WIZARD DONE", result.stdout)
        self.assertEqual(len(judged), len(expectations))
        for prompt, transcript in judged:
            self.assertRegex(transcript, prompt)

    def test_wizard_pty_fixture_builds_from_checked_in_go_source(self):
        with tempfile.TemporaryDirectory(prefix="journey-go-wizard-build-") as temporary:
            binary = Path(temporary) / "wizard-pty"
            build_wizard_pty_fixture(binary)
            self.assertTrue(binary.is_file())

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux procfs is required for PTY read readiness")
    def test_real_pty_unexpected_prompt_fails_at_the_terminal_read(self):
        runner = importlib.import_module("runner")
        child = (
            "import sys,time; "
            "print('Project directory: ', end='', flush=True); input(); "
            "print('Applying installation…', flush=True); time.sleep(0.1); "
            "print('Choose access mode: ', end='', flush=True); input()"
        )
        for expectations, message in (
                ([(r"Project directory", "/tmp/project")], "no prompt was expected"),
                ([(r"Project directory", "/tmp/project"),
                  (r"Platform channel", "stable")], "expected prompt 'Platform channel'")):
            with self.subTest(message=message):
                responder = runner.OrderedPromptResponder(expectations)
                with self.assertRaisesRegex(
                        RuntimeError,
                        rf"unexpected wizard prompt.*Choose access mode.*{message}"):
                    runner.run_pty_command(
                        [sys.executable, "-c", child], timeout=5, on_read_ready=responder,
                        start_new_session=True,
                    )

    @unittest.skipUnless(not sys.platform.startswith("linux"), "non-Linux unsupported-platform contract")
    def test_pty_readiness_reports_unsupported_platform_truthfully(self):
        from invocations import PtyReadinessUnsupported
        module = importlib.import_module("invocations")
        with self.assertRaisesRegex(PtyReadinessUnsupported, "not supported on Darwin"):
            module.pty_terminal_read_ready(os.getpid(), "/dev/pts/0")

    def test_secured_commit_scenario_installs_commit_through_marketplace_and_checks_its_group(self):
        runner = importlib.import_module("runner")
        setup = runner.runner_scenario("commit", secured=True)
        self.assertEqual(setup["installer"], "custom")
        self.assertEqual(setup["marketplace_packages"], ("@kb-labs/commit",))
        self.assertEqual(setup["command_help_paths"], (("commit", "commit", "--help"),))

    def test_unrelated_commit_smoke_does_not_block_selected_s181_install_step(self):
        selection = JourneySelection(
            requested=("S-181.7",), claims=frozenset({"S-181.7"}), owning_steps={},
            prerequisite_steps=frozenset(), prerequisite_flows=frozenset(), capabilities=frozenset(),
            runner_selector="agent:commit", requested_runners="",
        )
        journey = Journey("secured", "s181-commit-smoke-selection", selection=selection)
        graph = FlowGraph(journey, {})
        commit_smoke_calls = []
        result = runner.run_selected_first_value_smoke(
            graph, lambda: commit_smoke_calls.append("commit smoke"))
        self.assertEqual(result.status, "SKIPPED")
        self.assertEqual(commit_smoke_calls, [])

        s181_calls = []
        result = graph.dispatch_step("offline generated-secret install", "install", "platform.install",
                                     lambda: s181_calls.append("S-181.7") or None, cases=["S-181.7"])
        self.assertEqual(result.status, "PASS")
        self.assertEqual(s181_calls, ["S-181.7"])

    def test_commit_smoke_runs_for_full_journey_and_declared_prerequisite(self):
        full_journey = Journey("secured", "full-journey-commit-smoke")
        full_graph = FlowGraph(full_journey, {})
        calls = []
        runner.run_selected_first_value_smoke(full_graph, lambda: calls.append("full"))
        self.assertEqual(calls, ["full"])

        selection = JourneySelection(
            requested=("S-181.7",), claims=frozenset({"S-181.7"}), owning_steps={},
            prerequisite_steps=frozenset({"kb commit first value"}), prerequisite_flows=frozenset(),
            capabilities=frozenset(), runner_selector="agent:commit", requested_runners="",
        )
        prerequisite_graph = FlowGraph(Journey("secured", "prereq-commit-smoke", selection=selection), {})
        runner.run_selected_first_value_smoke(prerequisite_graph, lambda: calls.append("prerequisite"))
        self.assertEqual(calls, ["full", "prerequisite"])

        case_selection = JourneySelection(
            requested=("S-054.17",), claims=frozenset({"S-054.17"}), owning_steps={},
            prerequisite_steps=frozenset(), prerequisite_flows=frozenset(), capabilities=frozenset(),
            runner_selector="agent:commit", requested_runners="",
        )
        case_graph = FlowGraph(Journey("secured", "s054-commit-smoke", selection=case_selection), {})
        runner.run_selected_first_value_smoke(case_graph, lambda: calls.append("S-054.17"))
        self.assertEqual(calls, ["full", "prerequisite"])

    def test_project_mcp_smoke_is_skipped_for_unrelated_selected_s181_install_claim(self):
        runner = importlib.import_module("runner")
        selection = JourneySelection(
            requested=("S-181.7",), claims=frozenset({"S-181.7"}), owning_steps={},
            prerequisite_steps=frozenset(), prerequisite_flows=frozenset(),
            capabilities=frozenset({"platform.install", "gateway", "projects"}),
            runner_selector="agent-secured:commit", requested_runners="",
        )
        graph = FlowGraph(Journey("secured", "s181-project-mcp-selection", selection=selection), {})
        calls = []
        result = runner.run_selected_project_mcp(graph, lambda: calls.append("project MCP"))
        self.assertEqual(result.status, "SKIPPED")
        self.assertEqual(calls, [])

    def test_project_mcp_smoke_runs_for_full_mcp_claim_and_declared_prerequisite(self):
        runner = importlib.import_module("runner")
        calls = []
        full_graph = FlowGraph(Journey("secured", "full-project-mcp-smoke"), {})
        runner.run_selected_project_mcp(full_graph, lambda: calls.append("full"))

        mcp_selection = JourneySelection(
            requested=("S-140.5",), claims=frozenset({"S-140.5"}), owning_steps={},
            prerequisite_steps=frozenset(), prerequisite_flows=frozenset(), capabilities=frozenset({"mcp"}),
            runner_selector="agent-secured:commit", requested_runners="",
        )
        mcp_graph = FlowGraph(Journey("secured", "selected-project-mcp-smoke", selection=mcp_selection), {})
        runner.run_selected_project_mcp(mcp_graph, lambda: calls.append("MCP claim"))

        prerequisite_selection = JourneySelection(
            requested=("S-181.7",), claims=frozenset({"S-181.7"}), owning_steps={},
            prerequisite_steps=frozenset({"project MCP journey"}), prerequisite_flows=frozenset(),
            capabilities=frozenset(), runner_selector="agent-secured:commit", requested_runners="",
        )
        prerequisite_graph = FlowGraph(
            Journey("secured", "project-mcp-prerequisite", selection=prerequisite_selection), {})
        runner.run_selected_project_mcp(prerequisite_graph, lambda: calls.append("prerequisite"))
        self.assertEqual(calls, ["full", "MCP claim", "prerequisite"])

    def test_local_commit_scenario_uses_commit_installer_scenario(self):
        runner = importlib.import_module("runner")
        setup = runner.runner_scenario("commit", secured=False)
        self.assertEqual(setup["installer"], "commit")
        self.assertEqual(setup["marketplace_packages"], ())
        self.assertEqual(setup["command_help_paths"], (("commit", "commit", "--help"),))
        self.assertEqual(setup["components"], ())

    def test_explore_installs_components_for_both_access_modes(self):
        runner = importlib.import_module("runner")
        for secured in (False, True):
            with self.subTest(secured=secured):
                setup = runner.runner_scenario("explore", secured=secured)
                self.assertEqual(setup["components"], ("workflow", "mcp", "studio"))

    def test_secured_project_state_is_probed_only_after_initial_login(self):
        runner = importlib.import_module("runner")
        journey = Journey("secured", "initial-secured-session-order")
        graph = FlowGraph(journey, {"auth": ("host-running",), "project": ("host-running",)},
                          states={"host-running": {"passed": True, "evidence": "host ready"}})
        events = []
        runner.establish_initial_secured_session(graph, lambda: events.append("login"))
        graph.probe_state("project-registered", "project", "project show",
                          lambda: events.append("project probe"))
        self.assertEqual(events, ["login", "project probe"])
        self.assertTrue(graph.states["session"]["passed"])
        self.assertTrue(graph.states["project-registered"]["passed"])

    def test_project_mcp_uses_runner_mode_and_normal_authenticated_session(self):
        runner = importlib.import_module("runner")
        service_runner = importlib.import_module("service_runner")
        graph = FlowGraph(Journey("secured", "mcp-auth-smoke"), {})
        env = {}
        with patch.object(runner, "VARIANT", "default"), \
                patch.object(service_runner, "prepare_service_api_session") as prepare, \
                patch.object(service_runner, "service_api_token", return_value="test-session-token"), \
                patch.object(runner, "verify_project_mcp") as verify:
            runner.verify_selected_project_mcp(graph, env)
        prepare.assert_called_once_with(graph, "secured", env=env)
        verify.assert_called_once_with(env, False, runner.DEFAULT_ENABLED_SERVICES,
                                       token="test-session-token")

    def test_mcp_product_claim_selects_authenticated_smoke(self):
        runner = importlib.import_module("runner")
        selection = JourneySelection(
            requested=("S-140.5",), claims=frozenset({"S-140.5"}), owning_steps={},
            prerequisite_steps=frozenset(), prerequisite_flows=frozenset(), capabilities=frozenset({"mcp"}),
            runner_selector="service-secured:explore", requested_runners="",
        )
        graph = FlowGraph(Journey("secured", "secured-mcp-claim", selection=selection), {})
        calls = []
        runner.run_selected_project_mcp(graph, lambda: calls.append("secured MCP"))
        self.assertEqual(calls, ["secured MCP"])

    def test_local_project_mcp_uses_no_secured_session(self):
        runner = importlib.import_module("runner")
        service_runner = importlib.import_module("service_runner")
        graph = FlowGraph(Journey("local", "local-mcp-auth-smoke"), {})
        env = {}
        with patch.object(runner, "VARIANT", "secured"), \
                patch.object(service_runner, "prepare_service_api_session") as prepare, \
                patch.object(service_runner, "service_api_token") as token, \
                patch.object(runner, "verify_project_mcp") as verify:
            runner.verify_selected_project_mcp(graph, env)
        prepare.assert_not_called()
        token.assert_not_called()
        verify.assert_called_once_with(env, True, runner.DEFAULT_ENABLED_SERVICES, token=None)

    def test_recovery_reestablishes_host_before_dependent_session(self):
        runner = importlib.import_module("runner")
        journey = Journey("secured", "recovery-host-session-order")
        graph = FlowGraph(
            journey, {"host": ("platform-installed",), "auth": ("host-running",)},
            states={"platform-installed": {"passed": True, "evidence": "installed"},
                    "host-running": {"passed": True, "evidence": "host ready"},
                    "session": {"passed": True, "evidence": "session ready"}},
        )
        graph.invalidate_state("host-running", group="auth", step="recovery", evidence="host restarted")
        graph.invalidate_state("session", group="auth", step="recovery", evidence="session revoked")
        events = []
        runner.reestablish_host_and_session(
            graph, "recovery", lambda: events.append("host probe"),
            lambda: events.append("login"))
        consumer = graph.flow("secured consumer", "auth", "auth", lambda: events.append("consumer"))
        self.assertEqual(events, ["host probe", "login", "consumer"])
        self.assertEqual(consumer, "PASS")
        self.assertTrue(graph.states["host-running"]["passed"])
        self.assertTrue(graph.states["session"]["passed"])

    def test_selected_step_completion_names_unrun_step_and_claim(self):
        runner = importlib.import_module("runner")
        with patch.object(runner, "FIRST_FAILURE", ""):
            runner.CASE_JOURNEY = Journey("secured", "selected-step-completeness")
            missing = runner.check_selected_step_completion([], {
                "verify bootstrap credential after rollback": ["S-100.1"],
            }, {"verify bootstrap credential after rollback": {
                "S-100.1": ["e2e/journey/runner.py:1800"],
            }}, "agent:commit")
        self.assertEqual(missing, ["verify bootstrap credential after rollback (S-100.1)"])
        row = runner.CASE_JOURNEY.steps[-1]
        self.assertIn("selected step never ran", row.message)
        self.assertIn("S-100.1", row.message)
        runner.CASE_JOURNEY = None

    def test_selected_step_completion_passes_when_row_exists(self):
        runner = importlib.import_module("runner")
        row = {"name": "selected owner", "status": "PASS", "cases": ["S-100.1"],
               "runnerSelector": "service-local:explore", "executionSurface": "e2e/journey/service_runner.py",
               "source": "e2e/journey/plugin_author_steps.py", "sourceLine": 882}
        self.assertEqual(runner.check_selected_step_completion([{"steps": [row]}],
            {"selected owner": ["S-100.1"]},
            {"selected owner": {"S-100.1": ["e2e/journey/plugin_author_steps.py:882"]}},
            "service-local:explore"), [])

    def test_selected_step_completion_rejects_foreign_contexts_and_preserves_failures(self):
        runner = importlib.import_module("runner")
        owner = {"selected owner": ["S-100.1"]}
        source = {"selected owner": {"S-100.1": ["e2e/journey/plugin_author_steps.py:882"]}}
        base = {"name": "selected owner", "status": "PASS", "cases": ["S-100.1"],
                "runnerSelector": "service-local:explore", "executionSurface": "e2e/journey/service_runner.py",
                "source": "e2e/journey/plugin_author_steps.py", "sourceLine": 882}
        foreign = [
            {**base, "runnerSelector": "agent:commit"},
            {**base, "sourceLine": 883},
            {**base, "cases": ["S-100.2"]},
            {**base, "status": "SKIPPED"},
        ]
        with patch.object(runner, "fail") as failure:
            for row in foreign:
                self.assertEqual(runner.check_selected_step_completion(
                    [{"steps": [row]}], owner, source, "service-local:explore"),
                    ["selected owner (S-100.1)"])
            self.assertEqual(failure.call_count, len(foreign))
            failure.reset_mock()
            for status in ("FAIL", "BLOCKED"):
                self.assertEqual(runner.check_selected_step_completion(
                    [{"steps": [{**base, "status": status, "message": "owner detail"}]}],
                    owner, source, "service-local:explore"), [])
                self.assertIn(status, failure.call_args.args[0])

    def test_selected_claim_completion_is_scoped_to_current_runner_owner_map(self):
        selection = JourneySelection(
            requested=("S-100.1", "S-101.1"),
            claims=frozenset({"S-100.1", "S-101.1"}),
            owning_steps={"current runner owner": ("S-100.1",)},
            prerequisite_steps=frozenset(), prerequisite_flows=frozenset(),
            capabilities=frozenset(), runner_selector="service-secured:explore", requested_runners="",
            completion_owners={"current runner owner": ("S-100.1",)},
        )
        journey = Journey("secured", "runner-scoped-selected-claims", selection=selection)
        self.assertEqual(journey.missing_selected_claims([{
            "steps": [{"name": "other runner owner", "status": "PASS", "cases": ["S-101.1"]}],
        }]), ["S-100.1"])
        self.assertEqual(journey.missing_selected_claims([{
            "steps": [{"name": "current runner owner", "status": "PASS", "cases": ["S-100.1"]}],
        }]), [])

    def test_explicit_empty_runner_completion_scope_does_not_fall_back_to_global_owners(self):
        environment = {
            "KB_JOURNEY_CASES": "S-100.1",
            "KB_JOURNEY_SELECTED_STEPS": "S-100.1",
            "KB_JOURNEY_SELECTED_OWNING_STEPS": '{"global owner":["S-100.1"]}',
            "KB_JOURNEY_SELECTED_COMPLETION_OWNERS": "{}",
            "KB_JOURNEY_PREREQUISITE_STEPS": "[]",
            "KB_JOURNEY_PREREQUISITE_FLOWS": "[]",
            "KB_JOURNEY_SELECTED_CAPABILITIES": "",
            "KB_JOURNEY_RUNNER_SELECTOR": "agent:commit",
        }
        selection = read_journey_selection(environment, strict=True)
        journey = Journey("local", "empty-runner-completion-scope", selection=selection)
        self.assertEqual(journey.selected_owning_steps, {"global owner": ("S-100.1",)})
        self.assertEqual(journey.selected_completion_owners, {})
        self.assertEqual(journey.missing_selected_claims([]), [])

    def test_strict_selection_requires_one_exact_owner_source_callsite(self):
        from journey_selection import JourneySelectionError
        environment = {
            "KB_JOURNEY_CASES": "S-100.1",
            "KB_JOURNEY_SELECTED_STEPS": "S-100.1",
            "KB_JOURNEY_SELECTED_OWNING_STEPS": '{"owner":["S-100.1"]}',
            "KB_JOURNEY_SELECTED_COMPLETION_OWNERS": '{"owner":["S-100.1"]}',
            "KB_JOURNEY_PREREQUISITE_STEPS": "[]",
            "KB_JOURNEY_PREREQUISITE_FLOWS": "[]",
            "KB_JOURNEY_SELECTED_CAPABILITIES": "",
            "KB_JOURNEY_RUNNER_SELECTOR": "agent:commit",
        }
        with self.assertRaisesRegex(JourneySelectionError, "SELECTED_OWNING_SOURCES is missing"):
            read_journey_selection(environment, strict=True)
        environment["KB_JOURNEY_SELECTED_OWNING_SOURCES"] = (
            '{"owner":{"S-100.1":["e2e/journey/runner.py:1800",'
            '"e2e/journey/runner.py:1801"]}}')
        with self.assertRaisesRegex(JourneySelectionError, "exactly one owner source callsite"):
            read_journey_selection(environment, strict=True)

    def test_state_environment_exports_are_not_read_back_by_runner(self):
        sources = {path.name: path.read_text(encoding="utf-8")
                   for path in Path(__file__).parent.glob("*.py") if not path.name.startswith("test_")}
        self.assertEqual(state_environment_reader_violations(sources), [])

    def test_state_environment_reader_rail_rejects_an_internal_read_mutation(self):
        sources = {path.name: path.read_text(encoding="utf-8")
                   for path in Path(__file__).parent.glob("*.py") if not path.name.startswith("test_")}
        sources["runner.py"] += '\ndef mutated_internal_reader(env):\n    return env["KB_JOURNEY_STATES"]\n'
        self.assertTrue(any("mutated_internal_reader" not in item and "runner.py" in item
                            for item in state_environment_reader_violations(sources)))

    def test_state_environment_reader_rail_rejects_project_identity_read_in_child_entrypoint(self):
        sources = {path.name: path.read_text(encoding="utf-8")
                   for path in Path(__file__).parent.glob("*.py") if not path.name.startswith("test_")}
        sources["service_runner.py"] += (
            '\ndef mutated_child_entrypoint():\n'
            '    return os.environ.get("KB_JOURNEY_PROJECT_ID")\n'
        )
        self.assertTrue(any(item.startswith("service_runner.py:") and "KB_JOURNEY_PROJECT_ID" in item
                            for item in state_environment_reader_violations(sources)))

    def test_runner_state_reads_use_non_throwing_flow_graph_boundary(self):
        sources = {path.name: path.read_text(encoding="utf-8")
                   for path in Path(__file__).parent.glob("*.py") if not path.name.startswith("test_")}
        self.assertEqual(throwing_runner_state_read_violations(sources), [])

    def test_runner_state_read_rail_rejects_a_throwing_accessor_mutation(self):
        sources = {path.name: path.read_text(encoding="utf-8")
                   for path in Path(__file__).parent.glob("*.py") if not path.name.startswith("test_")}
        sources["runner.py"] += (
            '\ndef mutated_runner_entrypoint(graph):\n'
            '    return graph.state_value("project-registered")\n'
        )
        self.assertEqual(len(throwing_runner_state_read_violations(sources)), 1)

    def test_state_producers_are_registered_before_runner_gates_that_consume_them(self):
        runner = importlib.import_module("runner")
        source = Path(runner.__file__).read_text(encoding="utf-8")
        self.assertEqual(state_producer_order_violations(
            source, runner.OUTER_GROUP_DEPENDENCIES, runner.FLOW_GRAPH_STATE_PRODUCERS), [])

    def test_state_producer_order_rail_rejects_a_swapped_gate_and_producer(self):
        runner = importlib.import_module("runner")
        group, state = next((group, state)
                            for group, needed in runner.OUTER_GROUP_DEPENDENCIES.items()
                            for state in needed if state in runner.FLOW_GRAPH_STATE_PRODUCERS)
        producer = runner.FLOW_GRAPH_STATE_PRODUCERS[state]
        source = (
            "def _main(graph):\n"
            f"    graph.register_state_producer({state!r}, produce_state)\n"
            f"    graph.flow('consumer gate', {group!r}, 'journey.test', lambda: None)\n")
        self.assertEqual(state_producer_order_violations(
            source, runner.OUTER_GROUP_DEPENDENCIES, runner.FLOW_GRAPH_STATE_PRODUCERS), [])
        mutated = source.replace(
            f"    graph.register_state_producer({state!r}, produce_state)\n"
            f"    graph.flow('consumer gate', {group!r}, 'journey.test', lambda: None)\n",
            f"    graph.flow('consumer gate', {group!r}, 'journey.test', lambda: None)\n"
            f"    graph.register_state_producer({state!r}, produce_state)\n")
        violations = state_producer_order_violations(
            mutated, runner.OUTER_GROUP_DEPENDENCIES, runner.FLOW_GRAPH_STATE_PRODUCERS)
        self.assertEqual(len(violations), 1)
        self.assertIn(producer, violations[0])

    def test_failed_state_probe_blocks_its_producer_without_stopping_independent_flows(self):
        with tempfile.TemporaryDirectory(prefix="journey-state-producer-blocked-") as temporary:
            journey = Journey("local", "state-producer-blocked")
            graph = FlowGraph(
                journey,
                {"fixture-producer": ("project-registered",), "independent": ()},
                states={"project-registered": {
                    "passed": False,
                    "evidence": "kb project show exited 7: secondary shim missing",
                    "group": "project", "step": "kb project show/list", "claim": "no case claim",
                }},
            )
            check_calls = []
            blocked = graph.probe_state(
                "fixtures-installed", "fixture-producer", "project fixture setup",
                lambda: check_calls.append("ran"),
            )
            independent = graph.flow("independent setup", "independent", "journey.setup", lambda: None)
            result = journey.write_json(Path(temporary) / "journey.json")

            self.assertEqual(blocked.status, "BLOCKED")
            self.assertIn("project-registered", blocked.message)
            self.assertIn("secondary shim missing", blocked.message)
            self.assertEqual(check_calls, [])
            self.assertEqual(independent, "PASS")
            self.assertEqual(result.status, "BLOCKED")
            self.assertEqual(importlib.import_module("service_runner").journey_result_exit_code(result), 1)
            self.assertEqual(json.loads((Path(temporary) / "journey.json").read_text())["status"], "BLOCKED")

    @staticmethod
    def _selected_owner_sources(owners: dict) -> dict:
        """Build the same exact declaration identities the case resolver supplies."""
        from select_from_cases import _case_declarations

        root = Path(__file__).resolve().parents[2]
        sources = {}
        source_files = sorted((root / "e2e/journey").glob("*.py"))
        declarations_by_file = {
            path.relative_to(root).as_posix(): _case_declarations(path.relative_to(root).as_posix(), root)
            for path in source_files if not path.name.startswith("test_")
        }
        for owner, claims in owners.items():
            for claim in claims:
                matches = [f"{source}:{line}" for source, declarations in declarations_by_file.items()
                           for line, declaration in declarations.items()
                           if declaration.get("name") == owner and claim in declaration.get("cases", ())]
                if owner == "project MCP cross-project isolation" and claim == "S-140.5":
                    # The mocked service report represents the registered-project branch.
                    matches = [source for source in matches if source.endswith("service_runner.py:1171")]
                if owner == "selected isolated installer claim" and claim == "PC-001.4":
                    lines = Path(__file__).read_text(encoding="utf-8").splitlines()
                    line = next(index for index, value in enumerate(lines, 1)
                                if 'journey.step(step_name, "platform.install"' in value)
                    matches = [f"e2e/journey/test_runner.py:{line}"]
                if not matches:
                    raise AssertionError(f"test fixture owner {owner!r} claim {claim} has no declaration source")
                sources.setdefault(owner, {})[claim] = [matches[0]]
        return sources

    def _run_selected_main(self, root: Path, mode: str, *, selection: str | None = None,
                           update_variant_runner=None, selector: str | None = None,
                           scenario: str = "explore", selected_owners: dict | None = None,
                           extra_update_group: dict | None = None,
                           update_runner=None, service_profile: str = "nightly",
                           failed_project_probe: bool = False,
                           failed_stop_probe: bool = False,
                           selected_sources: dict | None = None,
                           prerequisite_steps: list[str] | None = None) -> tuple[int, str, dict, dict, dict]:
        runner = importlib.import_module("runner")
        summary = root / "reports" / "journey-summary.md"
        summary.parent.mkdir(parents=True)
        project = root / "fresh-project"
        project.mkdir()
        binary_dir = root / ".local" / "bin"
        binary_dir.mkdir(parents=True)
        (binary_dir / "kb-create").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        (binary_dir / "kb-create").chmod(0o755)
        (binary_dir / "kb").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        (binary_dir / "kb").chmod(0o755)
        platform = root / "kb-platform"
        platform_current = platform / "current"
        versioned_platform = platform / "versions" / "2.120.1"
        versioned_platform.mkdir(parents=True)
        platform.mkdir(exist_ok=True)
        platform_current.symlink_to(Path("versions") / "2.120.1")
        runtime_manifest = platform_current / "node_modules" / "@kb-labs" / "plugin-runtime" / "package.json"
        runtime_manifest.parent.mkdir(parents=True)
        shutil.copyfile(Path(__file__).resolve().parents[2] / "core/plugin-runtime/package.json", runtime_manifest)
        receipt_path = platform_current / ".kb" / "v2" / "receipt.json"
        receipt_path.parent.mkdir(parents=True)
        install_receipt = {
            "id": "receipt-main",
            "plan": {"releaseDigest": "f" * 64,
                     "request": {"scenarioId": "commit"},
                     "host": {"healthUrl": "http://127.0.0.1:41417/health"},
                     "serviceGraph": {"platformVersion": "2.120.1"},
                     "artifacts": [{"id": "fixture-package", "kind": "plugin",
                                    "package": "@kb-labs/fixture-package", "version": "1.0.0"}]},
            "marketplaceInstalls": [{"id": "@kb-labs/commit", "spec": "@kb-labs/commit@1.0.0",
                                     "version": "1.0.0", "source": "registry"}],
        }
        receipt_path.write_text(json.dumps(install_receipt), encoding="utf-8")
        selection = selection if selection is not None else "PC-001.2,PC-002.3,PC-002.8"
        if selected_owners is None:
            selected_owners = {
                "PC-001.2,PC-002.3,PC-002.8": {
                    "clean install leaves a running host and reports its resolved plan": ["PC-001.2"],
                    "platform readiness (gateway + baseline project and selected services)": ["PC-002.3"],
                    "registered project runtime identity": ["PC-002.8"],
                },
                "S-140.5": {"project MCP cross-project isolation": ["S-140.5"]},
                "PC-001.4": {"selected isolated installer claim": ["PC-001.4"]},
            }.get(selection, {})
        if selected_sources is None:
            selected_sources = self._selected_owner_sources(selected_owners)
        mode_variant = "default" if mode == "local" else "human-secured"
        front = "agent" if mode == "local" else "human"
        fixture_calls = []
        fixture_arguments = {}
        workflow_lint_commands = []
        host_cycle = []
        events = []
        studio_crons_restored = [False]
        host_running = False
        host_stopped = False
        project_registry = [{
            "id": "prj_main",
            "path": str(project.resolve()),
            "name": "fresh-project",
            "status": "active",
        }]
        project_registry_events = []

        def fake_run(command, *, env=None, cwd=None, **_kwargs):
            nonlocal host_running, host_stopped
            argv = [str(item) for item in command]
            if len(argv) > 1 and argv[1] in {"stop", "start"} and "--foreground" not in argv:
                host_cycle.append(argv[1])
                events.append(f"host:{argv[1]}")
                host_running = argv[1] == "start"
                host_stopped = argv[1] == "stop"
            elif len(argv) > 1 and argv[1] == "restart":
                host_running = True
            output = ""
            returncode = 0
            if len(argv) > 1 and argv[1] == "start" and "--foreground" not in argv:
                from journey_resources import host_log_paths
                structured_log = host_log_paths(platform)["structured"]
                structured_log.parent.mkdir(parents=True, exist_ok=True)
                structured_log.write_text('{"level":30,"time":1,"msg":"host started"}\n',
                                          encoding="utf-8")
            if argv[0].endswith("install.sh"):
                output = "installer ready"
            elif argv[:2] == ["node", "--version"]:
                output = "v24.18.1"
            elif len(argv) > 1 and argv[1] == "restart" and "--json" in argv:
                output = json.dumps({"ok": True, "data": {
                    "operation": "restart", "host": {"pid": 4242},
                }})
            elif len(argv) > 1 and argv[1] == "stop" and "--json" in argv:
                output = json.dumps({"ok": True, "data": {"operation": "stop"}})
            elif Path(argv[0]).name == "kb-create" and len(argv) > 1 and argv[1] == "start" and "--foreground" in argv and "--json" in argv:
                workspace_root = Path(__file__).resolve().parents[2]
                engine_helper = workspace_root / "core/plugin-runtime/src/platform-resolve/node-engine.mjs"
                required_major = subprocess.run(
                    ["node", str(engine_helper), "--required-major", str(runtime_manifest)],
                    check=True, capture_output=True, text=True,
                ).stdout.strip()
                actual_version = "20.19.4"
                details = {"requiredMajor": required_major, "actualVersion": actual_version}
                error = {
                    "code": "KB_NODE_VERSION_UNSUPPORTED",
                    "message": catalogued_error_message("KB_NODE_VERSION_UNSUPPORTED").format_map(details),
                    "details": details,
                    "hint": catalogued_error_hint("KB_NODE_VERSION_UNSUPPORTED", **details),
                }
                output = json.dumps({"ok": False, "error": error})
                returncode = 1
            elif argv[-1:] == ["--version"]:
                output = "kb-create 2.120.1"
            elif "version" in argv and "--json" in argv:
                output = json.dumps({"ok": True, "data": {"version": "2.120.1", "commit": "fixture-commit"}})
            elif argv[:2] == ["git", "status"]:
                output = "?? note.txt"
            elif "commit commit" in " ".join(argv):
                output = 'scope "root"'
            elif "doctor" in argv:
                output = json.dumps({"ok": True, "data": {"installed": True, "running": True,
                                    "reachable": True, "platform": {"ok": True}}})
            elif "auth" in argv and "status" in argv:
                output = json.dumps({"ok": True, "data": {"session": {"authenticated": False}}})
            elif "status" in argv:
                reported_running = True if failed_stop_probe and host_stopped else host_running
                output = json.dumps({"ok": True, "data": {"installed": True, "running": reported_running,
                                    "reachable": reported_running,
                                    "host": {"state": "running" if reported_running else "stopped"},
                                    "bootstrapCompleted": True,
                                    "installation": {"receiptId": "receipt-main"}}})
            elif "project show" in " ".join(argv):
                if failed_project_probe:
                    return subprocess.CompletedProcess(command, 7, "project show: secondary shim missing", ""), 0.0
                output = json.dumps({"ok": True, "data": {"project": {"id": "prj_main", "name": "fresh-project"}}})
            elif "project list" in " ".join(argv):
                if mode == "local" and selection == "":
                    project_registry_events.append(f"list:{len(project_registry)}")
                    projects = [item.copy() for item in project_registry]
                else:
                    projects = [{"id": "prj_main"}]
                output = json.dumps({"ok": True, "data": {"projects": projects}})
            elif mode == "local" and selection == "" and "project remove" in " ".join(argv):
                project_id = argv[argv.index("remove") + 1]
                removed = next((item for item in project_registry if item["id"] == project_id), None)
                if removed is None:
                    return subprocess.CompletedProcess(command, 1, "project not found", ""), 0.0
                project_registry.remove(removed)
                project_registry_events.append(f"remove:{project_id}")
                output = json.dumps({"ok": True, "data": {"project": removed}})
            elif mode == "local" and selection == "" and "project add" in " ".join(argv):
                project_path = argv[argv.index("add") + 1]
                project_name = argv[argv.index("--name") + 1]
                restored = {"id": "prj_main", "path": project_path,
                            "name": project_name, "status": "active"}
                project_registry[:] = [restored]
                project_registry_events.append(f"add:{restored['id']}")
                output = json.dumps({"ok": True, "data": {"project": restored}})
            elif "workflow defs list" in " ".join(argv):
                output = json.dumps({"ok": True, "data": [{"id": "journey-hello"}]})
            elif "workflow lint" in " ".join(argv):
                workflow_lint_commands.append(argv)
                output = json.dumps({"ok": True, "data": {"files": [{
                    "relativePath": ".kb/workflows/e2e-hello.yml", "ok": True,
                    "errors": [], "warnings": [],
                }]}})
            elif "workflow crons list" in " ".join(argv):
                project_root_name = Path(cwd).name if cwd else ""
                if project_root_name == "project-b" and not studio_crons_restored[0]:
                    crons = []
                else:
                    user_id = "studio-b" if project_root_name == "project-b" else "studio-a"
                    crons = [
                        {"id": "plugin:@kb-labs/steward:hourly", "source": "plugin"},
                        {"id": user_id, "source": "user"},
                    ]
                output = json.dumps({"ok": True, "data": {"crons": crons}})
            elif ("workflow runs list" in " ".join(argv)
                  and cwd is not None and Path(cwd).resolve() == (root / "project-b").resolve()):
                output = json.dumps({"ok": True, "data": []})
            elif "workflow run" in " ".join(argv) and "--workflow-id=journey-hello" in " ".join(argv):
                output = json.dumps({"ok": True, "data": {"runId": "run-studio-b-healthy"}})
            elif "workflow runs view" in " ".join(argv):
                output = json.dumps({"ok": True, "data": {"runId": "run-studio-b-healthy",
                                    "status": "success"}})
            elif any(item.endswith("service_runner.py") for item in argv):
                output_path = Path(argv[argv.index("--output") + 1])
                if failed_project_probe:
                    service_steps = [
                        {"name": "platform readiness (gateway + baseline project and selected services)", "status": "BLOCKED",
                         "message": "blocked by state project-registered: kb project show exited 7: secondary shim missing",
                         "cases": ["PC-002.3"]},
                        {"name": "independent auth check", "status": "PASS", "cases": ["PC-002.8"]},
                    ]
                else:
                    service_steps = ([{"name": "platform readiness (gateway + baseline project and selected services)", "status": "PASS",
                                       "cases": ["PC-002.3"]},
                                      {"name": "registered project runtime identity", "status": "PASS",
                                       "cases": ["PC-002.8"]}]
                                     if "PC-002.3" in selection else [])
                if "S-140.5" in selection:
                    service_steps.append({"name": "project MCP cross-project isolation", "status": "PASS",
                                          "cases": ["S-140.5"]})
                for step in service_steps:
                    for claim in step.get("cases", []):
                        owner_source = selected_sources.get(step.get("name"), {}).get(claim, [])
                        if len(owner_source) == 1:
                            source, source_line = owner_source[0].rsplit(":", 1)
                            step.update({"source": source, "sourceLine": int(source_line),
                                         "runnerSelector": selector or f"service-{mode}:explore",
                                         "executionSurface": "e2e/journey/service_runner.py"})
                states = {"service-api-session": {"passed": True, "value": None},
                          "project-registered": ({"passed": False,
                              "evidence": "kb project show exited 7: secondary shim missing",
                              "group": "project", "step": "kb project show/list", "claim": "no case claim"}
                              if failed_project_probe else {"passed": True,
                              "value": {"id": "prj_main", "root": str(project), "name": "fresh-project"}})}
                project_b = root / "project-b"
                project_b.mkdir(exist_ok=True)
                states["fixtures-installed"] = {"passed": True, "evidence": "fixture project registered",
                    "value": {"projectBId": "prj_b", "projectBRoot": str(project_b)}}
                states["adapter-defaults"] = {"passed": True, "value": {"verified": True}}
                if selection == "":
                    service_steps.append({"name": "Studio shell", "capability": "studio",
                                          "status": "PASS", "cases": []})
                    states["workflow-ready"] = {"passed": True, "value": {"workflowId": "journey-hello"}}
                payload = {
                    "status": "PASS", "steps": service_steps, "states": states,
                    "run_id": argv[argv.index("--run-id") + 1],
                    "case_run": {"runnerSelector": env["KB_JOURNEY_RUNNER_SELECTOR"]},
                }
                output_path.write_text(json.dumps(payload), encoding="utf-8")
                output = "service runner passed"
            elif "marketplace install" in " ".join(argv) and "@kb-labs/steward" in " ".join(argv):
                if "--scope" in argv and argv[argv.index("--scope") + 1] == "platform":
                    studio_crons_restored[0] = True
                output = json.dumps({"ok": True, "data": {
                    "scope": "platform", "installed": [{"id": "@kb-labs/steward"}],
                }})
            elif "install" in argv and "--json" in argv:
                host_running = True
                result_record = {"ok": True, "data": {"receipt": install_receipt,
                    "firstAdmin": {"email": "journey-admin@example.test",
                    "password": "JourneyPassw0rd!", "state": "disclosed"}},
                    "meta": {"stream": {"result": True}}}
                terminal = {"ok": True, "data": None, "meta": {"stream": {
                    "terminal": True, "exitCode": 0,
                }}}
                output = jsonl.encode_jsonl_records((result_record, terminal))
            else:
                output = json.dumps({"ok": True, "data": {}})
            return subprocess.CompletedProcess(command, returncode, output, ""), 0.0

        def fake_http(_opener, request, **_kwargs):
            url = request.full_url
            if url.endswith("/health/auth"):
                return 200, json.dumps({"data": {"ok": True, "activeAdmins": 1}}).encode(), None
            if url.endswith("/ready"):
                return 200, b"ok", None
            return 200, json.dumps({"channels": {"stable": "2.120.2", "canary": "2.120.3"}}).encode(), None

        base_env = {
            **runner.BASE_ENV,
            "KB_JOURNEY_SERVICE_PROFILE": service_profile,
            "KB_JOURNEY_SUMMARY": str(summary),
            "KB_JOURNEY_CASES": selection,
            "KB_JOURNEY_SELECTED_STEPS": selection,
            "KB_JOURNEY_SELECTED_OWNING_STEPS": json.dumps(selected_owners or {}),
            **({
                "KB_JOURNEY_SELECTED_COMPLETION_OWNERS": json.dumps(
                    {owner: list(claims) for owner, claims in selected_sources.items()}),
                "KB_JOURNEY_SELECTED_OWNING_SOURCES": json.dumps(selected_sources),
            } if selected_sources else {}),
            "KB_JOURNEY_PREREQUISITE_STEPS": json.dumps(
                prerequisite_steps if prerequisite_steps is not None else list(selected_owners or {})),
            "KB_JOURNEY_PREREQUISITE_FLOWS": "[]",
            "KB_JOURNEY_SELECTED_CAPABILITIES": (
                "workflow" if "S-002.1" in selection else
                "mcp" if "S-140.5" in selection else "platform.install,gateway,projects"),
            "KB_JOURNEY_GIT_REVISION": "fixture-commit",
            "KB_JOURNEY_RUNNER_SELECTOR": selector or f"service-{mode}:explore",
            "KB_CREATE_DOWNLOAD_BASE_URL": "http://journey.invalid/candidate",
        }
        console = io.StringIO()
        with ExitStack() as stack:
            for name, value in (("HOME", root), ("BIN", binary_dir), ("PLATFORM", platform),
                                ("PLATFORM_CURRENT", platform_current), ("PROJECT", project),
                                ("FRONT_DOOR", front), ("SCENARIO", scenario),
                                ("VARIANT", mode_variant), ("BASE_ENV", base_env)):
                stack.enter_context(patch.object(runner, name, value))
            stack.enter_context(patch.dict("os.environ", base_env, clear=True))
            original_append_step = Journey._append_step

            def append_test_owner_source(journey, step):
                appended = original_append_step(journey, step)
                for claim in step.cases:
                    owner_source = selected_sources.get(step.name, {}).get(claim, [])
                    if len(owner_source) == 1:
                        source, source_line = owner_source[0].rsplit(":", 1)
                        step.source = source
                        step.source_line = int(source_line)
                        step.runner_selector = journey.runner_selector
                        step.execution_surface = (journey.execution_surface
                                                  or "e2e/journey/runner.py")
                return appended

            stack.enter_context(patch.object(Journey, "_append_step", append_test_owner_source))
            stack.enter_context(patch.object(runner, "run", side_effect=fake_run))
            stack.enter_context(patch.object(
                runner, "run_command", side_effect=lambda command, **kwargs: fake_run(command, **kwargs)[0]))
            stack.enter_context(patch.object(runner, "open_http", side_effect=fake_http))
            stack.enter_context(patch.object(runner, "write_scoreboards"))
            if extra_update_group:
                original_outer_selection_groups = runner.outer_selection_groups
                def groups_with_update_owner():
                    groups = original_outer_selection_groups()
                    groups["update"] = {
                        **groups.get("update", {}),
                        "cases": tuple(extra_update_group.get("cases", ())),
                        "steps": tuple(extra_update_group.get("steps", ())),
                    }
                    return groups
                stack.enter_context(patch.object(runner, "outer_selection_groups",
                                                  side_effect=groups_with_update_owner))
            def fixture_result(name, claim=None):
                fixture_calls.append(name)
                events.append(name)
                journey = Journey(mode, name)
                if claim:
                    step_name = ("install and verify all eight optional-component profiles"
                                 if claim == "S-348.4" else "selected isolated installer claim")
                    runners = ("service-local:explore", "service-secured:explore") if claim == "S-348.4" else ()
                    journey.step(step_name, "platform.install", lambda: None, cases=[claim], runners=runners)
                    if claim == "S-348.4" and selected_sources:
                        source, line_text = selected_sources[step_name][claim][0].rsplit(":", 1)
                        owner_step = journey.steps[-1]
                        owner_step.source = source
                        owner_step.source_line = int(line_text)
                        owner_step.execution_surface = "e2e/journey/runner.py"
                return journey

            def fake_doctor_root_isolation_step(**kwargs):
                fixture_arguments["run_doctor_root_isolation_step"] = kwargs
                return fixture_result("run_doctor_root_isolation_step")

            def fake_studio_browser(command, env, _report, _mode, _strict, *, cases=(), **_kwargs):
                # Keep the runner's fresh, strict evidence check active in this test.
                report_path = Path(env["KB_STUDIO_PLAYWRIGHT_JSON"])
                report_path.parent.mkdir(parents=True, exist_ok=True)
                report_path.write_text(json.dumps({"suites": [{"specs": [
                    {"title": f"mock @{case}", "tests": [{"results": [{"status": "passed"}]}]}
                    for case in cases
                ]}]}), encoding="utf-8")
                return True, 0.0, ""

            for target, kwargs in (
                ("service_runner.restore_secured_cli_login", {"return_value": None}),
                ("runner.login_and_configure_secured_admin", {"return_value": None}),
                ("runner.run_local_auth_steps", {"return_value": Journey(mode, "local-auth")}),
                ("runner.run_secured_auth_steps", {"return_value": Journey(mode, "secured-auth")}),
                ("runner.create_studio_member", {"return_value": ("member@example.test", "JourneyMember123!")}),
                ("runner.create_studio_access_tokens", {"return_value": (
                    "admin-token-value-123", "member-token-value-456")}),
                ("runner.verify_broken_install_doctor", {}),
                ("runner.verify_listener_ownership", {"return_value": None}),
                ("runner.platform_listener_pids", {"return_value": {"4242"}}),
                ("runner._listener_pids_for_port", {"return_value": {"4242"}}),
                ("runner._listener_process_details", {"return_value": (
                    "kb-host", str(platform_current / ".kb/v2/bin"))}),
                ("runner._process_belongs_to_platform", {"return_value": True}),
                ("runner.run_installer_case_steps", {"side_effect": lambda **_kwargs:
                    fixture_result("run_installer_case_steps",
                                   "S-348.4" if "S-348.4" in selection.split(",") else "PC-001.4")}),
                ("runner.run_apply_scenario_step", {"side_effect": lambda **_kwargs:
                    fixture_result("run_apply_scenario_step")}),
                ("runner.run_invalid_request_step", {"side_effect": lambda **_kwargs:
                    fixture_result("run_invalid_request_step")}),
                ("runner.run_doctor_root_isolation_step", {"side_effect": fake_doctor_root_isolation_step}),
                ("runner.run_missing_project_request_steps", {"side_effect": lambda **_kwargs:
                    fixture_result("run_missing_project_request_steps")}),
                ("runner.run_cli_auth_status", {"return_value": None}),
                ("runner.run_platform_update_steps", {
                    "side_effect": update_runner or (lambda **_kwargs: Journey(mode, "platform-update"))}),
                ("runner.run_platform_channel_steps", {"return_value": Journey(mode, "platform-channel")}),
                ("runner.verify_project_mcp", {}),
                ("runner.prepare_workflow_fixtures", {}),
                ("runner.run_workflow_journey", {"side_effect": lambda journey, **_kwargs:
                    journey.step("initialize solo project workflow", "workflow", lambda: None,
                                 cases=["S-002.1"])}),
                ("runner.run_uninstall_group", {"side_effect": lambda *_args, **_kwargs:
                    events.append("uninstall") or True}),
                ("runner.prepare_studio_fixtures", {"return_value": {}}),
                ("runner.run_studio_browser_step", {"side_effect": fake_studio_browser}),
            ):
                stack.enter_context(patch(target, **kwargs))
            stack.enter_context(redirect_stdout(console))
            code = runner.main(update_variant_runner=update_variant_runner)
        service_report = summary.with_name(f"service-{mode}.json")
        payload = json.loads(service_report.read_text()) if service_report.is_file() else {}
        return code, console.getvalue(), payload, runner.CASE_JOURNEY.result().__dict__, {
            "fixture_calls": fixture_calls,
            "fixture_arguments": fixture_arguments,
            "workflow_lint_commands": workflow_lint_commands,
            "host_cycle": host_cycle,
            "events": events,
            "project_registry_events": project_registry_events,
            "first_failure": runner.FIRST_FAILURE,
        }

    # case: S-262.8
    def test_main_smoke_selection_completes_in_both_modes(self):
        runner = importlib.import_module("runner")
        isolated_groups = [group.__name__ for group in runner.ISOLATED_FIXTURE_GROUPS]
        for mode in ("local", "secured"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory(prefix="journey-main-smoke-") as temporary:
                code, summary, service, outer, observed = self._run_selected_main(Path(temporary), mode)
                self.assertEqual(code, 0)
                self.assertNotIn("runner crash", summary)
                service_claims = {claim for step in service["steps"] for claim in step.get("cases", [])}
                self.assertTrue({"PC-002.3", "PC-002.8"}.issubset(service_claims))
                self.assertIn("SKIPPED workflow execution journey: not selected", summary)
                self.assertIn("SKIPPED platform update journey: not selected", summary)
                self.assertIn("SKIPPED installed platform bootstrap: not selected; the install operation ran earlier; this flow is only a selection marker", summary)
                self.assertEqual(observed["fixture_calls"], [])
                self.assertEqual(observed["host_cycle"], ["stop", "start"])
                self.assertEqual(observed["events"], ["host:stop", "host:start"])
                skipped_groups = [group for group in isolated_groups
                                  if f"SKIPPED {group}: not selected" in summary]
                self.assertEqual(skipped_groups, isolated_groups)
                for group in isolated_groups:
                    self.assertEqual(summary.count(f"SKIPPED {group}: not selected"), 1)
                self.assertIn({"claimId": "PC-001.2", "kind": "journey", "status": "PASS"},
                              outer["case_run"]["claims"])

    def test_studio_steward_install_uses_installed_cli_path(self):
        runner = importlib.import_module("runner")
        cli_path = "/tmp/kb-journey-home/.local/bin/kb"
        project = Path("/tmp/project-a")
        observed = {}

        def run_cli(command, **kwargs):
            observed["command"] = command
            observed["kwargs"] = kwargs
            return subprocess.CompletedProcess(command, 0, "", ""), 0.0

        result, elapsed = runner.run_studio_steward_install(
            {"KB_JOURNEY_CLI_PATH": cli_path}, project, run_cli)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(elapsed, 0.0)
        self.assertEqual(observed["command"], [
            cli_path, "marketplace", "install", "@kb-labs/steward", "--scope", "platform", "--json",
        ])
        self.assertEqual(observed["kwargs"], {"env": {"KB_JOURNEY_CLI_PATH": cli_path},
                                               "cwd": project, "timeout": 180})

    def test_main_project_b_selection_runs_its_state_handoff(self):
        with tempfile.TemporaryDirectory(prefix="journey-main-project-b-") as temporary:
            code, output, service, outer, observed = self._run_selected_main(
                Path(temporary), "local", selection="S-140.5")
        self.assertEqual(code, 0)
        self.assertNotIn("runner crash", output)
        self.assertIn("SKIPPED installed platform bootstrap: not selected; the install operation ran earlier; this flow is only a selection marker", output)
        service_claims = {claim for step in service["steps"] for claim in step.get("cases", [])}
        self.assertIn("S-140.5", service_claims)
        self.assertTrue(service["states"]["fixtures-installed"]["value"]["projectBRoot"])

    def test_selected_solo_workflow_lint_runs_after_fixture_state_handoff(self):
        owner_name = "initialize solo project workflow"
        with tempfile.TemporaryDirectory(prefix="journey-workflow-lint-handoff-") as temporary:
            code, output, service, outer, observed = self._run_selected_main(
                Path(temporary), "local", selection="S-002.1",
                selected_owners={owner_name: ["S-002.1"]})

        self.assertEqual(code, 0, output)
        self.assertTrue(service["states"]["fixtures-installed"]["passed"])
        lint_steps = [step for step in outer["steps"] if step.get("name") == "workflow fixture lint"]
        self.assertEqual(len(lint_steps), 1, json.dumps(outer, sort_keys=True))
        self.assertEqual(lint_steps[0]["status"], "PASS", json.dumps(outer, sort_keys=True))
        self.assertTrue(observed["workflow_lint_commands"])
        self.assertTrue(all(".kb/workflows/e2e-hello.yml" in " ".join(command)
                            for command in observed["workflow_lint_commands"]))
        claim = next(row for row in outer["case_run"]["claims"] if row["claimId"] == "S-002.1")
        self.assertEqual(claim["status"], "PASS", output)

    def test_workflow_fixture_lint_requires_one_valid_result_for_the_target_file(self):
        success = lambda files: subprocess.CompletedProcess(
            ["kb", "workflow", "lint", "--json"], 0,
            json.dumps({"ok": True, "data": {"files": files}}), "")
        valid = {"relativePath": ".kb/workflows/e2e-hello.yml", "ok": True, "errors": [], "warnings": []}
        invalid = {"relativePath": ".kb/workflows/e2e-hello.yml", "ok": False,
                   "errors": ["invalid workflow"], "warnings": []}

        self.assertIsNone(runner.workflow_fixture_lint_failure(success([valid])))
        self.assertIn("exactly one result", runner.workflow_fixture_lint_failure(success([])))
        self.assertIn("did not validate", runner.workflow_fixture_lint_failure(success([invalid])))
        self.assertIn("exactly one result", runner.workflow_fixture_lint_failure(success([valid, valid])))

    def test_main_runs_selected_update_journey_owner_and_fails_when_it_registers_no_row(self):
        runner = importlib.import_module("runner")
        owner_name = "helper-owned selected claim"
        claim = "S-100.1"
        selected_owners = {owner_name: [claim]}
        update_group = {"cases": [claim], "steps": [owner_name]}

        def update_with_owner(**_kwargs):
            journey = _kwargs["parent_journey"]
            journey.step("helper-owned selected claim", "platform.update", lambda: None,
                         cases=["S-100.1"])
            return journey

        source_lines, source_start = __import__("inspect").getsourcelines(update_with_owner)
        source_tree = ast.parse(textwrap.dedent("".join(source_lines)))
        declaration = next(node for node in ast.walk(source_tree)
                           if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                           and node.func.attr == "step" and len(node.args) >= 1
                           and isinstance(node.args[0], ast.Constant)
                           and node.args[0].value == owner_name
                           and any(keyword.arg == "cases" and isinstance(keyword.value, ast.List)
                                   and [item.value for item in keyword.value.elts
                                        if isinstance(item, ast.Constant)] == [claim]
                                   for keyword in node.keywords))
        source_path = Path(__file__).resolve().relative_to(Path(__file__).resolve().parents[2])
        selected_sources = {owner_name: {claim: [f"{source_path}:{source_start + declaration.lineno - 1}"]}}

        with tempfile.TemporaryDirectory(prefix="journey-main-selected-update-") as temporary:
            with patch("runner.project_b_fixture_from_state",
                       return_value=runner.ProjectBRootValid(project_id="prj_b", root=Path(temporary))):
                code, output, _service, outer, _observed = self._run_selected_main(
                    Path(temporary), "local", selection=claim, selector="agent:commit",
                    scenario="commit", selected_owners=selected_owners,
                    extra_update_group=update_group, update_runner=update_with_owner,
                    selected_sources=selected_sources)
        self.assertEqual(code, 0, output)
        self.assertIn(owner_name, [step["name"] for step in outer["steps"]])
        self.assertNotIn(f"SKIPPED {owner_name}: not selected", output)

        with tempfile.TemporaryDirectory(prefix="journey-main-missing-update-row-") as temporary:
            with patch("runner.project_b_fixture_from_state",
                       return_value=runner.ProjectBRootValid(project_id="prj_b", root=Path(temporary))):
                code, output, _service, outer, _observed = self._run_selected_main(
                    Path(temporary), "local", selection=claim, selector="agent:commit",
                    scenario="commit", selected_owners=selected_owners,
                    extra_update_group=update_group, selected_sources=selected_sources,
                    update_runner=lambda **_kwargs: Journey("local", "unregistrable-update-journey"))
        self.assertEqual(code, 1, output)
        self.assertIn("selected step never ran", output)
        self.assertIn(owner_name, output)
        self.assertIn(claim, output)
        self.assertTrue(any(step["name"].startswith("selected step never ran") for step in outer["steps"]))

    def test_main_full_plan_completes_without_a_claim_selection(self):
        runner = importlib.import_module("runner")
        isolated_groups = [group.__name__ for group in runner.ISOLATED_FIXTURE_GROUPS]
        variant_args = []

        def fake_update_variants(**kwargs):
            variant_args.append(kwargs)
            return Journey("local", "update-variants")

        with tempfile.TemporaryDirectory(prefix="journey-main-full-plan-") as temporary:
            code, output, service, outer, observed = self._run_selected_main(
                Path(temporary), "local", selection="", update_variant_runner=fake_update_variants)
        self.assertEqual(code, 0, output)
        self.assertEqual(outer["status"], "PASS", json.dumps(outer, sort_keys=True))
        required_studio_rows = {
            "Studio dashboard with selected project",
            "Studio project attachment isolation with empty Project A",
            "Studio workflow history with empty Project B",
            "Studio late browser verdict",
            "Studio workflow run list shows project scope and completion time",
        }
        studio_rows = {step["name"]: step["status"] for step in outer["steps"]
                       if step.get("name") in required_studio_rows}
        self.assertEqual(studio_rows, {name: "PASS" for name in required_studio_rows},
                         json.dumps(outer, sort_keys=True))
        stop_claim = next(claim for claim in outer["case_run"]["claims"]
                          if claim["claimId"] == "PC-002.4")
        self.assertEqual(stop_claim["status"], "PASS", output)
        self.assertNotIn("SKIPPED", output)
        self.assertIn({"claimId": "PC-001.2", "kind": "journey", "status": "PASS"},
                      outer["case_run"]["claims"])
        self.assertTrue(service["states"]["fixtures-installed"]["value"]["projectBRoot"])
        self.assertEqual(len(variant_args), 1)
        self.assertEqual(variant_args[0]["project_b"].resolve(),
                         Path(service["states"]["fixtures-installed"]["value"]["projectBRoot"]).resolve())
        self.assertEqual(observed["fixture_calls"], isolated_groups)
        self.assertEqual(observed["fixture_arguments"]["run_doctor_root_isolation_step"]["marketplace_npm_url"],
                         runner.REGISTRY)
        self.assertEqual(observed["host_cycle"], ["stop", "start", "stop", "start", "stop"])
        self.assertEqual(observed["events"], [
            "host:stop", "host:start", "host:stop", *isolated_groups, "host:start", "host:stop",
            "uninstall",
        ])
        self.assertEqual(observed["project_registry_events"], ["list:1", "list:1"])

    def test_stop_failure_is_captured_and_final_uninstall_still_runs(self):
        with tempfile.TemporaryDirectory(prefix="journey-main-stop-failure-") as temporary:
            code, _output, _service, outer, observed = self._run_selected_main(
                Path(temporary), "local", selection="", failed_stop_probe=True,
                update_variant_runner=lambda **_kwargs: Journey("local", "update-variants"))
        self.assertEqual(code, 1)
        stop_claim = next(claim for claim in outer["case_run"]["claims"]
                          if claim["claimId"] == "PC-002.4")
        self.assertEqual(stop_claim["status"], "FAIL")
        self.assertIn("status did not report host.state stopped", observed["first_failure"])
        self.assertIn("uninstall", observed["events"])

    def test_failed_update_keeps_candidate_version_known_and_runs_independent_cleanup(self):
        update_calls = []
        update_results = []
        def fail_update(**kwargs):
            update_calls.append(kwargs)
            receipt_path = Path(kwargs["platform_root"]) / "current" / ".kb" / "v2" / "receipt.json"
            receipt = json.loads(receipt_path.read_text())
            receipt["plan"]["serviceGraph"]["platformVersion"] = kwargs["updated_version"]
            receipt_path.write_text(json.dumps(receipt))
            journey = Journey("secured", "platform-update", parent=kwargs["parent_journey"])

            def fail_stage():
                raise RuntimeError("outside-install path changed: /tmp/launcher/index.json")

            journey.step("stage candidate update", "platform.update", fail_stage, cases=["S-023.3"])
            journey.step("verify updated receipt", "platform.update", lambda: None,
                         cases=["S-023.4"], requires=("step:stage candidate update",))
            update_results.append(journey.result().__dict__)
            return journey

        with tempfile.TemporaryDirectory(prefix="journey-main-failed-update-") as temporary:
            code, output, service, outer, _observed = self._run_selected_main(
                Path(temporary), "secured", selection="", update_runner=fail_update)

        self.assertEqual(len(update_calls), 1)
        self.assertEqual(code, 1, output)
        self.assertIn("outside-install path changed", output)
        states = importlib.import_module("runner").ACTIVE_OUTER_GRAPH.states
        self.assertEqual(states["expected-platform-version"], "2.120.2")
        self.assertTrue(states["platform-version-known"]["passed"])
        cleanup = next(step for step in outer["steps"] if step["name"] == "uninstall platform")
        self.assertEqual(cleanup["status"], "PASS")
        dependent_flow = next(step for step in outer["steps"]
                              if step["name"] == "workflow execution journey")
        self.assertEqual(dependent_flow["status"], "BLOCKED")
        self.assertIn("host-running", dependent_flow["message"])
        update_failure = next(step for step in update_results[0]["steps"]
                              if step["name"] == "stage candidate update")
        update_dependent = next(step for step in update_results[0]["steps"]
                                if step["name"] == "verify updated receipt")
        self.assertEqual(update_failure["status"], "FAIL")
        self.assertEqual(update_dependent["status"], "BLOCKED")
        self.assertIn("outside-install path changed", update_dependent["message"])

    def test_failed_update_emits_blocked_secured_auth_and_workflow_claims(self):
        runner = importlib.import_module("runner")
        auth_claims = [f"S-042.{step}" for step in range(1, 7)]
        workflow_claims = [f"S-056.{step}" for step in range(1, 4)]
        selected = auth_claims + workflow_claims
        with patch.dict(os.environ, {
            "KB_JOURNEY_CASES": ",".join(selected),
            "KB_JOURNEY_SELECTED_STEPS": ",".join(selected),
            "KB_JOURNEY_SELECTED_CAPABILITIES": "auth,workflow",
            "KB_JOURNEY_RUNNER_SELECTOR": "service-secured:explore",
        }, clear=False):
            selection = importlib.import_module("journey_selection").read_journey_selection(os.environ)
            journey = Journey("secured", "update-failure-dependent-claims", selection=selection)
            groups = runner.outer_selection_groups()
            graph = FlowGraph(
                journey,
                runner.OUTER_GROUP_DEPENDENCIES,
                states={"host-running": {
                    "passed": False,
                    "evidence": "post-update host probe failed after update changed an outside-root path",
                    "group": "update",
                    "step": "verify state after update/rollback/channel",
                    "claim": "S-023.3",
                }},
                groups=groups,
            )
            auth_status = graph.flow("secured auth journey", "auth", "auth.invite-reset",
                                     lambda: self.fail("blocked auth actions must not run"), cases=auth_claims)
            workflow_status = graph.flow("workflow execution journey", "workflow", "workflow",
                                         lambda: self.fail("blocked workflow actions must not run"),
                                         cases=workflow_claims)

        self.assertEqual((auth_status, workflow_status), ("BLOCKED", "BLOCKED"))
        claims = {claim: step for step in journey.steps for claim in step.cases}
        self.assertEqual(set(claims), set(selected))
        for claim in selected:
            self.assertEqual(claims[claim].status, "BLOCKED", claim)
            self.assertIn("state host-running", claims[claim].message, claim)
            self.assertIn("post-update host probe failed", claims[claim].message, claim)

    def test_main_selected_update_runs_only_the_declared_rollback_scan_chain(self):
        runner = importlib.import_module("runner")
        selected_name = "verify disclosed bootstrap credential absent after update and rollback"
        prerequisite_names = [
            "save installed receipt, config, and host status",
            "stage update and leave the running host on its current version",
            "explicitly restart services onto the installed version",
            "roll back to version N with explicit non-TTY confirmation",
            "verify restored receipt, config, host, and project command",
        ]
        owning = {selected_name: ["S-100.1"]}
        executions = []
        results = []

        def selected_update(**kwargs):
            executions.append(kwargs)
            journey = Journey("secured", "selected-update", parent=kwargs["parent_journey"])
            for name in prerequisite_names:
                requires = ()
                if name == prerequisite_names[1]:
                    requires = (f"step:{prerequisite_names[0]}",)
                elif name == prerequisite_names[2]:
                    requires = (f"step:{prerequisite_names[1]}",)
                elif name == prerequisite_names[3]:
                    requires = (f"step:{prerequisite_names[2]}",)
                elif name == prerequisite_names[4]:
                    requires = (f"step:{prerequisite_names[3]}",)
                if name == prerequisite_names[0]:
                    requires = ("state:project-registered",)
                journey.step(name, "platform.update", lambda: None,
                             cases=["S-023.1"], requires=requires)
            journey.step(selected_name, "platform.rollback", lambda: None,
                         cases=["S-100.1"], requires=(f"step:{prerequisite_names[-1]}",))
            journey.step("unselected update claim", "platform.update", lambda: "must not run",
                         cases=["S-023.2"])
            results.append(journey.result().__dict__)
            return journey

        with tempfile.TemporaryDirectory(prefix="journey-main-selected-update-") as temporary:
            with patch("runner.project_b_fixture_from_state",
                       return_value=runner.ProjectBRootValid(
                           project_id="prj_b", root=Path(temporary))):
                code, output, _service, outer, _observed = self._run_selected_main(
                    Path(temporary), "secured", selection="S-100.1",
                    selector="service-secured:explore", selected_owners=owning,
                    prerequisite_steps=prerequisite_names,
                    update_runner=selected_update, update_variant_runner=lambda **_kwargs: Journey(
                        "secured", "fake-variants"),
                )
        self.assertNotIn("platform update journey", output)
        self.assertNotIn("unknown journey prerequisite", output)
        self.assertEqual(len(executions), 1)
        self.assertEqual(results[0]["status"], "PASS")
        self.assertEqual(next(step["status"] for step in results[0]["steps"]
                              if step["name"] == "unselected update claim"), "SKIPPED")
        self.assertNotIn("unselected update claim", output)
        self.assertEqual(outer["status"], "PASS")

    def test_main_selected_update_blocks_rollback_scan_when_declared_prerequisite_fails(self):
        selected_name = "verify disclosed bootstrap credential absent after update and rollback"
        first_prerequisite = "roll back to version N with explicit non-TTY confirmation"
        owning = {selected_name: ["S-100.1"]}

        def failed_update(**kwargs):
            journey = Journey("secured", "selected-update-failure", parent=kwargs["parent_journey"])
            journey.step(first_prerequisite, "platform.rollback", lambda: "rollback command failed",
                         cases=["S-024.2"])
            journey.step(selected_name, "platform.rollback", lambda: None, cases=["S-100.1"],
                         requires=(f"step:{first_prerequisite}",))
            failed_results.append(journey.result().__dict__)
            return journey

        failed_results = []
        with tempfile.TemporaryDirectory(prefix="journey-main-selected-update-failure-") as temporary:
            code, output, _service, outer, _observed = self._run_selected_main(
                Path(temporary), "secured", selection="S-100.1",
                selector="service-secured:explore", selected_owners=owning,
                prerequisite_steps=[first_prerequisite],
                update_runner=failed_update,
            )
        self.assertEqual(code, 1)
        self.assertIn("platform update journey", output)
        self.assertIn(first_prerequisite, output)
        scan = next(step for step in failed_results[0]["steps"] if step["name"] == selected_name)
        self.assertEqual(scan["status"], "BLOCKED")
        self.assertIn(f"step:{first_prerequisite} ended FAIL", scan["details"]["prerequisiteFailures"][0])

    def test_main_full_secured_update_has_project_registration_state_without_conditional_step(self):
        runner = importlib.import_module("runner")
        captured = []

        def full_update(**kwargs):
            captured.append(kwargs)
            return Journey("secured", "full-update", parent=kwargs["parent_journey"])

        def full_variants(**_kwargs):
            return Journey("secured", "full-update-variants")

        with tempfile.TemporaryDirectory(prefix="journey-main-full-secured-update-") as temporary:
            with patch("runner.project_b_fixture_from_state",
                       return_value=runner.ProjectBRootValid(
                           project_id="prj_b", root=Path(temporary))):
                code, output, _service, _outer, _observed = self._run_selected_main(
                    Path(temporary), "secured", selection="", selector="service-secured:explore",
                    update_runner=full_update, update_variant_runner=full_variants,
                )
        self.assertNotIn("platform update journey", output)
        self.assertNotIn("unknown journey prerequisite", output)
        self.assertEqual(len(captured), 1)
        state = runner.ACTIVE_OUTER_GRAPH.states.get("project-registered")
        self.assertIsNotNone(state)
        self.assertTrue(state["passed"])

    def test_selected_step_is_blocked_by_failed_flow_graph_state_prerequisite(self):
        with patch.dict("os.environ", {
                "KB_JOURNEY_SELECTED_STEPS": "S-100.1",
                "KB_JOURNEY_PREREQUISITE_STEPS": "[]",
                "KB_JOURNEY_PREREQUISITE_FLOWS": "[]",
                "KB_JOURNEY_SELECTED_OWNING_STEPS": "{}",
        }, clear=False):
            parent = Journey("secured", "state-dependent-parent")
            graph = FlowGraph(parent, {}, states={"project-registered": {
                "passed": False, "evidence": "project registration failed",
            }})
            journey = Journey("secured", "state-dependent-child", parent=parent)
            result = journey.step("rollback scan", "platform.rollback", lambda: None,
                                  cases=["S-100.1"], requires=("state:project-registered",))
        self.assertEqual(result.status, "BLOCKED")
        self.assertIn("state:project-registered ended FAIL", result.message)

    def test_failed_project_probe_does_not_crash_runner_and_still_writes_summary(self):
        with tempfile.TemporaryDirectory(prefix="journey-failed-project-state-") as temporary:
            code, output, service, _outer, _observed = self._run_selected_main(
                Path(temporary), "local", selection="PC-002.3,PC-002.8",
                selected_owners={
                    "platform readiness (gateway + baseline project and selected services)": ["PC-002.3"],
                    "registered project runtime identity": ["PC-002.8"],
                },
                failed_project_probe=True,
            )
            self.assertEqual(code, 1)
            self.assertNotIn("runner crash", output)
            self.assertTrue((Path(temporary) / "reports" / "journey-summary.md").is_file())
            self.assertIs(service["states"]["project-registered"]["passed"], False)
            dependent = next(step for step in service["steps"]
                             if step["name"] == "platform readiness (gateway + baseline project and selected services)")
            independent = next(step for step in service["steps"]
                               if step["name"] == "independent auth check")
            self.assertEqual(dependent["status"], "BLOCKED")
            self.assertIn("project-registered", dependent["message"])
            self.assertIn("secondary shim missing", dependent["message"])
            self.assertEqual(independent["status"], "PASS")

    def test_main_selected_installer_claim_runs_only_its_fixture_group_and_host_cycle(self):
        runner = importlib.import_module("runner")
        installer_group = runner.INSTALLER_CASE_GROUP.__name__
        with tempfile.TemporaryDirectory(prefix="journey-main-installer-claim-") as temporary:
            code, output, _service, outer, observed = self._run_selected_main(
                Path(temporary), "local", selection="PC-001.4", selector="agent:commit")
        self.assertEqual(code, 0, output)
        self.assertEqual(observed["fixture_calls"], [installer_group])
        self.assertEqual(observed["host_cycle"], ["stop", "start", "stop", "start"])
        self.assertEqual(observed["events"], [
            "host:stop", "host:start", "host:stop", installer_group, "host:start",
        ])
        self.assertEqual(output.count(f"SKIPPED {installer_group}: not selected"), 0)
        claim_status = {claim["claimId"]: claim["status"] for claim in outer["case_run"]["claims"]}
        self.assertEqual(claim_status["PC-001.4"], "PASS")

    # case: S-348.4
    def test_main_selected_component_profile_runs_installer_fixture_in_local_service_journey(self):
        runner = importlib.import_module("runner")
        from select_from_cases import _case_declarations

        installer_group = runner.INSTALLER_CASE_GROUP.__name__
        source = "e2e/journey/installer_case_steps.py"
        root = Path(__file__).resolve().parents[2]
        source_line = next(line for line, declaration in _case_declarations(source, root).items()
                           if declaration.get("name") == "install and verify all eight optional-component profiles"
                           and "S-348.4" in declaration.get("cases", ()))
        owner = "install and verify all eight optional-component profiles"
        selected_sources = {owner: {"S-348.4": [f"{source}:{source_line}"]}}
        with tempfile.TemporaryDirectory(prefix="journey-main-s348-installer-") as temporary:
            code, output, _service, outer, observed = self._run_selected_main(
                Path(temporary), "local", selection="S-348.4", selector="service-local:explore",
                selected_owners={owner: ["S-348.4"]}, selected_sources=selected_sources)
        self.assertEqual(observed["fixture_calls"], [installer_group])
        self.assertIn(installer_group, observed["events"])
        self.assertEqual(output.count(f"SKIPPED {installer_group}: not selected"), 0)
        self.assertEqual(code, 0, output)
        claims = {claim["claimId"]: claim["status"] for claim in outer["case_run"]["claims"]}
        self.assertEqual(claims["S-348.4"], "PASS")

    @staticmethod
    def _project_command(command, **_kwargs):
        if command[0] == "bash":
            payload = {"ok": True, "data": {"project": {"id": "prj_selected", "name": "selected"}}}
        else:
            payload = {"ok": True, "data": {"projects": [{"id": "prj_selected"}]}}
        return importlib.import_module("subprocess").CompletedProcess(command, 0, json.dumps(payload), ""), 0.0

    def _project_graph(self, *, selected, capabilities):
        runner = importlib.import_module("runner")
        service_runner = importlib.import_module("service_runner")
        env = {"KB_JOURNEY_SELECTED_STEPS": selected,
               "KB_JOURNEY_SELECTED_CAPABILITIES": capabilities}
        with patch.dict(os.environ, env, clear=True):
            journey = Journey("local", "project-registration-state")
            groups = runner.outer_selection_groups()
            states = {"host-running": {"passed": True, "evidence": "host running"},
                      "platform-version-known": {"passed": True, "evidence": "version known"}}
            graph = FlowGraph(journey, runner.OUTER_GROUP_DEPENDENCIES, groups=groups, states=states)
        return runner, service_runner, journey, graph

    def test_selected_project_claims_run_the_registered_project_state_producer(self):
        runner, _service_runner, _journey, graph = self._project_graph(
            selected="PC-002.3,PC-002.8", capabilities="gateway,projects")
        with patch("runner.run", side_effect=self._project_command):
            runner.establish_project_registration(graph, Path("/tmp/project"), {})

        self.assertTrue(graph.states["project-registered"]["passed"])
        self.assertEqual(graph.state_value("project-registered"), {
            "id": "prj_selected", "root": str(Path("/tmp/project").resolve()), "name": "selected",
        })
        child_env = {}
        runner.export_graph_state_to_child_environment(graph, child_env)
        self.assertEqual(json.loads(child_env["KB_JOURNEY_STATES"])["project-registered"]["value"],
                         graph.state_value("project-registered"))
        self.assertEqual(graph.journey.flows["verify installed project registration"][0], "PASS")

    def test_project_producer_dependency_mutation_is_detected(self):
        runner, _service_runner, _journey, graph = self._project_graph(
            selected="PC-002.3,PC-002.8", capabilities="gateway,projects")
        graph.groups["project"]["produces"] = ()
        output = io.StringIO()
        with redirect_stdout(output), patch("runner.run", side_effect=self._project_command):
            runner.establish_project_registration(graph, Path("/tmp/project"), {})

        self.assertEqual(graph.journey.flows["verify installed project registration"][0], "SKIPPED")
        self.assertIn("SKIPPED verify installed project registration: not selected", output.getvalue())
        self.assertIsNot(graph.states.get("project-registered", {}).get("passed"), True)

    def test_failed_project_registration_blocks_both_selected_service_claims(self):
        runner, service_runner, journey, graph = self._project_graph(
            selected="PC-002.3,PC-002.8", capabilities="gateway,projects")

        def failed_show(command, **_kwargs):
            return importlib.import_module("subprocess").CompletedProcess(
                command, 7, "project show refused", ""), 0.0

        with patch("runner.run", side_effect=failed_show):
            runner.establish_project_registration(graph, Path("/tmp/project"), {})
        service_journey = Journey("local", "project-registration-consumers")
        service_graph = FlowGraph(
            service_journey,
            {name: spec["depends_on"] for name, spec in service_runner.SERVICE_GROUPS.items()},
            groups=service_runner.SERVICE_GROUPS,
            states={**graph.states,
                    "service-api-session": {"passed": True, "evidence": "local mode", "value": None}},
        )
        for claim, group, capability in (("PC-002.3", "platform", "gateway"),
                                         ("PC-002.8", "projects", "projects")):
            service_graph.dispatch_step(claim, group, capability, lambda: None, cases=[claim])

        self.assertEqual([step.status for step in service_journey.steps], ["BLOCKED", "BLOCKED"])
        self.assertTrue(all("project-registered" in step.message and "kb project show exited 7" in step.message
                            for step in service_journey.steps))
        self.assertEqual(journey.result().status, "FAIL")
        self.assertEqual(journey.result().first_failure["name"], "verify installed project registration")

    def test_project_registration_is_not_needed_for_install_only_selection_and_skip_is_visible(self):
        runner, _service_runner, _journey, graph = self._project_graph(
            selected="PC-001.2", capabilities="platform.install")
        output = io.StringIO()
        with redirect_stdout(output), patch("runner.run", side_effect=self._project_command):
            runner.establish_project_registration(graph, Path("/tmp/project"), {})

        self.assertNotIn("project-registered", graph.states)
        self.assertIn("SKIPPED verify installed project registration: not selected", output.getvalue())
        self.assertEqual(graph.journey.flows["verify installed project registration"][0], "SKIPPED")

    def test_blocked_summary_names_its_row_without_changing_first_failure_contract(self):
        runner = importlib.import_module("runner")
        journey = Journey("local", "blocked-verdict-format")
        journey.blocked("resource preflight", "platform.update", "not enough memory", cases=["S-052.1"])
        result = journey.result()
        self.assertEqual(result.status, "BLOCKED")
        self.assertIsNone(result.first_failure)
        self.assertEqual(runner.journey_verdict_detail(result.__dict__), "resource preflight: not enough memory")

    def _run_node_guard_terminal_path(self, *, execute_selected: bool) -> tuple[int, str, str, bool]:
        with tempfile.TemporaryDirectory(prefix="journey-final-outcome-") as temporary:
            root = Path(temporary)
            report = root / "summary" / "journey-summary.md"
            with tempfile.TemporaryDirectory(prefix="journey-runner-import-") as import_home:
                with patch("tempfile.mkdtemp", return_value=import_home):
                    runner = importlib.import_module("runner")

            selection = "S-042.1,S-042.2"
            selected_claims = selection.split(",")
            selected_owners = {f"claim {claim_id}": [claim_id] for claim_id in selected_claims}
            lines = Path(__file__).read_text(encoding="utf-8").splitlines()
            source_line = next(index for index, value in enumerate(lines, 1)
                               if "runner.CASE_JOURNEY.step(" in value and "claim_id" in value)
            source = f"e2e/journey/test_runner.py:{source_line}"
            selected_sources = {
                f"claim {claim_id}": {claim_id: [source]} for claim_id in selected_claims
            }
            workspace_root = Path(__file__).resolve().parents[2]
            engine_helper = workspace_root / "core/plugin-runtime/src/platform-resolve/node-engine.mjs"
            required_major = subprocess.run(
                ["node", str(engine_helper), "--required-major", str(workspace_root / "package.json")],
                check=True, capture_output=True, text=True,
            ).stdout.strip()
            expected_hint = catalogued_error_hint(
                "KB_NODE_VERSION_UNSUPPORTED", requiredMajor=required_major, actualVersion="20.19.4",
            )
            completed = subprocess.CompletedProcess(
                ["install.sh", "--version"], 0,
                stdout=f"KB_NODE_VERSION_UNSUPPORTED {expected_hint}", stderr="",
            )

            def run_node_guard(*_args, **_kwargs):
                if execute_selected:
                    for claim_id in selection.split(","):
                        runner.CASE_JOURNEY.step(
                            f"claim {claim_id}", "test", lambda: None, cases=[claim_id])
                        step = runner.CASE_JOURNEY.steps[-1]
                        step.source = "e2e/journey/test_runner.py"
                        step.source_line = source_line
                        step.runner_selector = runner.CASE_JOURNEY.runner_selector
                        step.execution_surface = "e2e/journey/runner.py"
                return completed, 0.0

            with patch.dict("os.environ", {
                    "KB_JOURNEY_CASES": selection,
                    "KB_JOURNEY_SELECTED_STEPS": selection,
                    "KB_JOURNEY_SELECTED_OWNING_STEPS": json.dumps(selected_owners),
                    "KB_JOURNEY_SELECTED_COMPLETION_OWNERS": json.dumps(selected_owners),
                    "KB_JOURNEY_SELECTED_OWNING_SOURCES": json.dumps(selected_sources),
                    "KB_JOURNEY_SELECTED_CAPABILITIES": "platform.install",
                    "KB_JOURNEY_PREREQUISITE_STEPS": "[]",
                    "KB_JOURNEY_PREREQUISITE_FLOWS": "[]",
                    "KB_JOURNEY_RUNNER_SELECTOR": "agent:commit",
                    "KB_JOURNEY_SUMMARY": str(report),
                    "HOME": str(root),
                }, clear=False), \
                 patch.object(runner, "HOME", root), \
                 patch.object(runner, "BIN", root / "missing-bin"), \
                 patch.object(runner, "PLATFORM", root / "platform"), \
                 patch.object(runner, "VARIANT", "wrong-node"), \
                 patch.object(runner, "BASE_ENV", {
                     **runner.BASE_ENV,
                     "KB_CREATE_DOWNLOAD_BASE_URL": "http://journey.invalid/candidate",
                 }), \
                 patch.object(runner, "FIRST_FAILURE", ""), \
                 patch.object(runner, "run", side_effect=run_node_guard), \
                 patch.object(runner, "write_scoreboards"), \
                 patch.object(runner, "dump_failure_state") as dump_failure_state:
                exit_code = runner.main()
                summary = report.read_text(encoding="utf-8")
                return exit_code, summary, runner.FIRST_FAILURE, dump_failure_state.called

    def test_main_terminal_outcome_fails_exit_and_summary_for_missing_selection(self):
        exit_code, summary, first_failure, dumped_state = self._run_node_guard_terminal_path(
            execute_selected=False)

        self.assertEqual(exit_code, 1)
        self.assertTrue(dumped_state)
        self.assertIn("| FAIL |", summary)
        expected = "selected step never ran in its registered owner context: claim S-042.1 (S-042.1)"
        self.assertIn(expected, summary)
        self.assertEqual(
            first_failure,
            expected,
        )

    def test_main_terminal_outcome_passes_when_all_selected_claims_executed(self):
        exit_code, summary, _first_failure, dumped_state = self._run_node_guard_terminal_path(
            execute_selected=True)

        self.assertEqual(exit_code, 0)
        self.assertFalse(dumped_state)
        self.assertIn("| PASS |", summary)

    def test_capture_case_failure_can_read_before_claims_split_across_journeys_run(self):
        with tempfile.TemporaryDirectory(prefix="journey-runner-import-") as temporary:
            with patch("tempfile.mkdtemp", return_value=temporary):
                runner = importlib.import_module("runner")

        with patch.dict("os.environ", {"KB_JOURNEY_SELECTED_STEPS": "S-042.1,S-042.2"}, clear=False):
            installer_journey = Journey("local", "installer-local-service-explore")
            service_journey = Journey("local", "service-local")
            installer_journey.step("candidate provenance", "journey.setup", lambda: None, role="lifecycle")
            with patch.object(runner, "CASE_JOURNEY", installer_journey), patch.object(runner, "FIRST_FAILURE", ""):
                runner.capture_case_failure()
                self.assertEqual(runner.FIRST_FAILURE, "")
            installer_journey.step("installer claim", "install", lambda: None, cases=["S-042.1"])
            service_journey.step("service claim", "gateway", lambda: None, cases=["S-042.2"])
            self.assertEqual(installer_journey.result().status, "PASS")
            self.assertEqual(service_journey.result().status, "PASS")

    def test_run_level_selection_completion_merges_journeys(self):
        with tempfile.TemporaryDirectory(prefix="journey-runner-import-") as temporary:
            with patch("tempfile.mkdtemp", return_value=temporary):
                runner = importlib.import_module("runner")

        selected = "S-042.1,S-042.2,S-042.3"
        Journey.reset_run_registry()
        try:
            with patch.dict("os.environ", {"KB_JOURNEY_SELECTED_STEPS": selected}, clear=False):
                first = Journey("local", "first-journey")
                first.step("first claim", "test", lambda: None, cases=["S-042.1"])
                second = Journey("local", "second-journey")
                second.step("second claim", "test", lambda: None, cases=["S-042.2"])
                second.step("third claim", "test", lambda: None, cases=["S-042.3"])
            results = [journey.result().__dict__ for journey in Journey.run_instances()]
            with patch.object(runner, "CASE_JOURNEY", first), patch.object(runner, "FIRST_FAILURE", ""):
                self.assertEqual(runner.check_selected_claim_completion(results), [])
                self.assertEqual(runner.FIRST_FAILURE, "")
        finally:
            Journey.reset_run_registry()

    def test_run_level_selection_completion_fails_only_missing_claims(self):
        with tempfile.TemporaryDirectory(prefix="journey-runner-import-") as temporary:
            with patch("tempfile.mkdtemp", return_value=temporary):
                runner = importlib.import_module("runner")

        with patch.dict(os.environ, {
                "KB_JOURNEY_CASES": "S-042.1,S-042.2,S-042.3",
                "KB_JOURNEY_SELECTED_STEPS": "S-042.1,S-042.2,S-042.3",
        }, clear=False):
            journey = Journey("local", "missing-claim-completion")
        with patch.object(runner, "CASE_JOURNEY", journey), patch.object(runner, "FIRST_FAILURE", ""):
            runner.check_selected_claim_completion(
                [{"steps": [{"status": "PASS", "cases": ["S-042.1"]}]}])
            self.assertEqual(
                runner.FIRST_FAILURE,
                "selected claim steps did not execute: S-042.2, S-042.3; "
                "the selected runner did not call their registered step functions",
            )

    def test_split_mode_resolver_claims_are_the_runner_completion_selection(self):
        from select_from_cases import coverage_results, selection_from_coverage

        requested = "S-045.4,S-045.5"
        coverage = coverage_results()
        Journey.reset_run_registry()
        try:
            for mode in ("local", "secured"):
                resolved = selection_from_coverage(
                    coverage, requested, mode=mode, requested_runners="")
                self.assertEqual(len(resolved["steps"]), 1)
                env = {
                    "KB_JOURNEY_CASES": requested,
                    "KB_JOURNEY_SELECTED_STEPS": ",".join(resolved["steps"]),
                }
                with patch.dict(os.environ, env, clear=False):
                    journey = Journey(mode, f"split-mode-completion-{mode}")
                    journey.step("selected claim", "journey.test", lambda: None,
                                 cases=resolved["steps"])
                with patch.object(runner, "CASE_JOURNEY", journey), \
                        patch.object(runner, "FIRST_FAILURE", ""):
                    self.assertEqual(
                        runner.check_selected_claim_completion([journey.result().__dict__]), [])
                self.assertEqual(journey.selection, requested.split(","))
                self.assertEqual(journey.selected_steps, set(resolved["steps"]))
        finally:
            Journey.reset_run_registry()

    def test_real_failure_remains_first_when_selection_claims_never_execute(self):
        with tempfile.TemporaryDirectory(prefix="journey-runner-import-") as temporary:
            with patch("tempfile.mkdtemp", return_value=temporary):
                runner = importlib.import_module("runner")

        with patch.dict("os.environ", {"KB_JOURNEY_SELECTED_STEPS": "S-042.1,S-042.2"}, clear=False):
            journey = Journey("local", "aborted-run")
            journey.step("install", "platform.install", lambda: "install command failed", cases=["S-042.1"])
            result = journey.result()
        with patch.object(runner, "CASE_JOURNEY", journey), \
                patch.object(runner, "FIRST_FAILURE", "install command failed: exit 1"):
            missing = runner.check_selected_claim_completion([result.__dict__])
            self.assertEqual(missing, ["S-042.2"])
            self.assertEqual(runner.FIRST_FAILURE, "install command failed: exit 1")
        self.assertEqual(result.case_run["claims"], [
            {"claimId": "S-042.1", "kind": "journey", "status": "FAIL"},
        ])

    def test_json_install_refusal_branch_records_j55_envelope_as_case_fail(self):
        with tempfile.TemporaryDirectory(prefix="journey-runner-import-") as temporary:
            with patch("tempfile.mkdtemp", return_value=temporary):
                runner = importlib.import_module("runner")
        journey = Journey("local", "j55-install-refusal")
        envelope = {
            "code": "KB_INSTALL_LAYOUT_UNSUPPORTED",
            "message": "This platform root does not use the supported versioned installation layout.",
            "cause": "read installation identity: open /tmp/kb-platform/installer/layout.json: no such file or directory",
            "hint": "Choose a fresh writable path, then run `kb-create install --platform-root NEW_ROOT`.",
        }
        process_status = 1
        self.assertEqual(process_status, catalogued_exit(envelope["code"]))
        result = subprocess.CompletedProcess(
            ["kb-create", "install", "--json"], process_status,
            stdout="\n".join((
                json.dumps({"ok": False, "error": envelope}),
                json.dumps({"ok": True, "data": None,
                            "meta": {"stream": {"terminal": True, "exitCode": process_status}}}),
            )) + "\n", stderr="",
        )
        with patch.object(runner, "CASE_JOURNEY", journey), patch.object(runner, "FIRST_FAILURE", ""):
            handled = runner.handle_json_install_failure("install", result)
            first_failure = runner.FIRST_FAILURE

        report = journey.result()
        self.assertTrue(handled)
        self.assertEqual(report.status, "FAIL")
        self.assertEqual(report.first_failure["name"], "JSON install progress")
        self.assertIn("PC-001.17", report.first_failure["cases"])
        self.assertEqual(report.first_failure["details"]["productEnvelope"], envelope)
        self.assertIn(envelope["cause"], report.first_failure["message"])
        self.assertIn(envelope["hint"], report.first_failure["message"])
        self.assertEqual(first_failure, f"kb-create install --json: {envelope['code']}: {envelope['message']}; cause={envelope['cause']}; hint={envelope['hint']}")

class ProjectRegistrationContractTests(unittest.TestCase):
    def test_project_registration_accessor_returns_a_typed_value_or_state_failure(self):
        runner = importlib.import_module("runner")

        valid_graph = FlowGraph(Journey("secured", "typed-project-state"), {}, states={
            "project-registered": {"passed": True, "value": {
                "id": "prj_123", "root": "/workspace/project", "name": "Project"}},
        })
        project = runner.project_registration_from_state(
            valid_graph.state_value_if_passed("project-registered"))
        self.assertEqual((project.project_id, project.root, project.name),
                         ("prj_123", "/workspace/project", "Project"))

        failed_graph = FlowGraph(Journey("secured", "failed-project-state"), {
            "studio": ("project-registered",),
        }, states={
            "project-registered": {"passed": False, "evidence": "kb project show exited 7",
                                   "group": "project", "step": "registration probe", "claim": "no case claim"},
        })
        self.assertEqual(failed_graph.flow(
            "Studio browser journey", "studio", "studio",
            lambda: runner.project_registration_from_state(None)), "BLOCKED")
        blocked = failed_graph.journey.steps[-1]
        self.assertEqual(blocked.status, "BLOCKED")
        self.assertIn("project-registered", blocked.message)
        self.assertIn("kb project show exited 7", blocked.message)
        with self.assertRaisesRegex(RuntimeError, "valid project result"):
            runner.project_registration_from_state(
                failed_graph.state_value_if_passed("project-registered"))


class BrokenInstallDoctorEvidenceTests(unittest.TestCase):
    def test_missing_doctor_sentinel_is_persisted_through_apply(self):
        runner = importlib.import_module("runner")
        with tempfile.TemporaryDirectory(prefix="journey-doctor-secret-setup-") as temp:
            root = Path(temp)
            home = root / "home"
            platform = root / "platform"
            current = platform / "current"
            active = platform / "versions" / "2.120.1"
            active.mkdir(parents=True)
            current.symlink_to(Path("versions") / active.name)
            receipt = current / ".kb/v2/receipt.json"
            secret_state = active / runner.layout_value(
                "sharedRuntimePaths.kb_v2_secret-state_json.platformPath")
            decoy_secret_state = platform / runner.layout_value(
                "sharedRuntimePaths.kb_v2_secret-state_json.statePath")
            home.mkdir()
            receipt.parent.mkdir(parents=True)
            secret_state.parent.mkdir(parents=True, exist_ok=True)
            decoy_secret_state.parent.mkdir(parents=True, exist_ok=True)
            receipt.write_text(json.dumps({"plan": {"request": {
                "platformRoot": str(platform), "serviceProfile": "default",
            }}}), encoding="utf-8")
            secret = "doctor-test-secret-sentinel"
            xdg_data_home = root / "xdg" / "data"
            xdg_data_home.mkdir(parents=True)
            secret_state.write_text(json.dumps({
                "schema": 2, "generation": 1,
                "requirements": {"gateway.internalSecret": "previous-configured-value"},
            }), encoding="utf-8")
            decoy_secret_state.write_text(json.dumps({
                "schema": 2, "generation": 1,
                "requirements": {"gateway.internalSecret": "unrelated-decoy-value"},
            }), encoding="utf-8")
            seen = []
            diagnostics = {}

            def apply(args, *, env, timeout):
                seen.append(args)
                secret_state.write_text(json.dumps({
                    "schema": 2, "generation": 2,
                    "requirements": {"gateway.internalSecret": secret},
                }), encoding="utf-8")
                return (subprocess.CompletedProcess(args, 0, json.dumps({"ok": True,
                    "data": {"operation": "apply"}}), ""), 0.0)

            with (patch.object(runner, "HOME", home),
                  patch.object(runner, "PLATFORM", platform),
                  patch.object(runner, "PLATFORM_CURRENT", current),
                  patch.object(runner, "run", side_effect=apply)):
                self.assertTrue(runner.ensure_doctor_secret_configured(
                    "kb-create", {"KB_JOURNEY_DOCTOR_SECRET": secret,
                                  "XDG_DATA_HOME": str(xdg_data_home)}, secret,
                    diagnostics=diagnostics))

            self.assertEqual(len(seen), 1)
            self.assertEqual(json.loads(secret_state.read_text(encoding="utf-8"))["generation"], 2)
            self.assertEqual(json.loads(decoy_secret_state.read_text(encoding="utf-8"))["generation"], 1)
            args = seen[0]
            self.assertIn("--input", args)
            index_option = args.index("--index")
            self.assertEqual(args[index_option + 1], str(
                xdg_data_home / "kb-create" / "release-index.json"))
            self.assertIn(str(platform), args)
            self.assertIn("gateway.internalSecret=KB_JOURNEY_DOCTOR_SECRET", args)
            self.assertEqual(list(home.glob(".doctor-secret-request-*.json")), [])
            self.assertEqual(diagnostics, {
                "alreadyConfigured": False,
                "setupAttempted": True,
                "setupExitCode": 0,
                "setupErrorClass": None,
                "failureStage": "configured",
                "configured": True,
            })
            self.assertNotIn(secret, json.dumps(diagnostics))

    def test_failed_secret_apply_records_only_safe_error_metadata(self):
        runner = importlib.import_module("runner")
        with tempfile.TemporaryDirectory(prefix="journey-doctor-secret-failure-") as temp:
            root = Path(temp)
            home = root / "home"
            platform = root / "platform"
            current = platform / "current"
            active = platform / "versions" / "2.120.1"
            active.mkdir(parents=True)
            current.symlink_to(Path("versions") / active.name)
            receipt = current / ".kb/v2/receipt.json"
            secret_state = active / runner.layout_value(
                "sharedRuntimePaths.kb_v2_secret-state_json.platformPath")
            decoy_secret_state = platform / runner.layout_value(
                "sharedRuntimePaths.kb_v2_secret-state_json.statePath")
            home.mkdir()
            receipt.parent.mkdir(parents=True)
            secret_state.parent.mkdir(parents=True, exist_ok=True)
            decoy_secret_state.parent.mkdir(parents=True)
            receipt.write_text(json.dumps({"plan": {"request": {
                "platformRoot": str(platform), "serviceProfile": "default",
            }}}), encoding="utf-8")
            secret = "doctor-test-secret-sentinel"
            previous_secret = "previous-configured-value"
            secret_state.write_text(json.dumps({
                "schema": 2, "generation": 1,
                "requirements": {"gateway.internalSecret": previous_secret},
            }), encoding="utf-8")
            decoy_secret_state.write_text(json.dumps({
                "schema": 2, "generation": 1,
                "requirements": {"gateway.internalSecret": secret},
            }), encoding="utf-8")
            result = subprocess.CompletedProcess(
                ["kb-create", "apply", "--json"], 1,
                json.dumps({"ok": False, "error": {
                    "code": "KB_RESTART_WORK_IN_FLIGHT",
                    "message": f"unsafe raw detail containing {secret}",
                    "cause": f"private state {previous_secret}",
                }}), "private stderr output")
            diagnostics = {}

            with (patch.object(runner, "HOME", home),
                  patch.object(runner, "PLATFORM", platform),
                  patch.object(runner, "PLATFORM_CURRENT", current),
                  patch.object(runner, "run", return_value=(result, 0.0))):
                self.assertFalse(runner.ensure_doctor_secret_configured(
                    "kb-create", {"KB_JOURNEY_DOCTOR_SECRET": secret}, secret,
                    diagnostics=diagnostics))

            self.assertEqual(diagnostics, {
                "alreadyConfigured": False,
                "setupAttempted": True,
                "setupExitCode": 1,
                "setupErrorClass": "restart_work_in_flight",
                "failureStage": "apply_failed",
                "configured": False,
            })
            serialized = json.dumps(diagnostics)
            self.assertNotIn(secret, serialized)
            self.assertNotIn(previous_secret, serialized)
            self.assertNotIn("private stderr", serialized)
            self.assertEqual(list(home.glob(".doctor-secret-request-*.json")), [])

    def test_receipt_diagnostic_checks_the_stored_secret_and_all_output_streams(self):
        runner = importlib.import_module("runner")
        with tempfile.TemporaryDirectory(prefix="journey-broken-doctor-") as temp:
            root = Path(temp)
            platform = root / "platform"
            current = platform / "current"
            active = platform / "versions" / "2.120.1"
            active.mkdir(parents=True)
            current.symlink_to(Path("versions") / "2.120.1")
            receipt = current / ".kb/v2/receipt.json"
            secret_state = active / runner.layout_value(
                "sharedRuntimePaths.kb_v2_secret-state_json.platformPath")
            decoy_secret_state = platform / runner.layout_value(
                "sharedRuntimePaths.kb_v2_secret-state_json.statePath")
            project = root / "project"
            note = project / "note.txt"
            receipt.parent.mkdir(parents=True)
            secret_state.parent.mkdir(parents=True, exist_ok=True)
            decoy_secret_state.parent.mkdir(parents=True, exist_ok=True)
            project.mkdir()
            receipt.write_text('{"receipt":"test"}', encoding="utf-8")
            secret = "doctor-test-secret-sentinel"
            secret_state.write_text(json.dumps({
                "schema": 2,
                "generation": 1,
                "requirements": {"gateway.internalSecret": secret},
                "bootstrap": {},
            }), encoding="utf-8")
            decoy_secret_state.write_text(json.dumps({
                "schema": 2, "generation": 1,
                "requirements": {"gateway.internalSecret": "different-decoy-value"},
            }), encoding="utf-8")
            note.write_bytes(b"journey first value\n")
            failures = []
            recorded = []
            hint = "Run `kb-create install` to create the platform, then retry `kb-create doctor`."
            responses = [
                (subprocess.CompletedProcess(
                    ["kb-create", "doctor", "--json"], 1,
                    json.dumps({"ok": False, "error": {
                        "code": "KB_INSTALL_RECEIPT_UNAVAILABLE",
                        "message": "No active installation receipt was found.",
                        "hint": hint, "correlationId": "corr-test"}}), ""), 0.0),
                (subprocess.CompletedProcess(
                    ["kb-create", "doctor"], 1,
                    f"KB_INSTALL_RECEIPT_UNAVAILABLE: No active installation receipt was found.\nHint: {hint}\n"
                    "    ↳ correlationId: human-corr-test\n", ""), 0.0),
                (subprocess.CompletedProcess(
                    ["kb-create", "doctor", "--json"], 0,
                    json.dumps({"ok": True, "data": {"installed": True, "running": True,
                        "reachable": True, "platform": {"ok": True}}}), ""), 0.0),
            ]
            expected_commands = [
                ["kb-create", "doctor", "--platform-root", str(platform), "--json"],
                ["kb-create", "doctor", "--platform-root", str(platform)],
                ["kb-create", "doctor", "--platform-root", str(platform), "--json"],
            ]
            hidden_receipt = receipt.with_name("receipt.journey-hidden.json")
            run_calls = []

            def checked_run(args, *, env, timeout):
                index = len(run_calls)
                self.assertLess(index, len(expected_commands), "unexpected extra doctor invocation")
                self.assertEqual(args, expected_commands[index])
                self.assertEqual(timeout, 120)
                self.assertEqual(env.get("KB_JOURNEY_DOCTOR_SECRET"), secret)
                self.assertNotIn(secret, args, "the configured secret must not be passed in CLI arguments")
                self.assertEqual(json.loads(secret_state.read_text(encoding="utf-8"))
                                 .get("requirements", {}).get("gateway.internalSecret"), secret)
                if index < 2:
                    self.assertFalse(receipt.exists(), "doctor must run after the active receipt is hidden")
                    self.assertEqual(hidden_receipt.read_bytes(), b'{"receipt":"test"}')
                else:
                    self.assertTrue(receipt.is_file(), "recovery doctor must run after receipt restoration")
                    self.assertFalse(hidden_receipt.exists())
                run_calls.append(args)
                return responses[index]

            with (patch.object(runner, "PLATFORM", platform),
                  patch.object(runner, "PLATFORM_CURRENT", current),
                  patch.object(runner, "PROJECT", project),
                  patch.object(runner, "run", side_effect=checked_run),
                  patch.object(runner, "fail", side_effect=failures.append),
                  patch.object(runner, "record_case", side_effect=lambda *args, **kwargs:
                               recorded.append((args, kwargs)))):
                runner.verify_broken_install_doctor("kb-create", {"KB_JOURNEY_DOCTOR_SECRET": secret})

            self.assertEqual(failures, [])
            self.assertEqual(run_calls, expected_commands)
            self.assertEqual(note.read_bytes(), b"journey first value\n")
            self.assertTrue(receipt.is_file())
            claims = {case_id for _, kwargs in recorded for case_id in kwargs.get("cases", [])}
            self.assertIn("S-349.3", claims)
            self.assertIn("S-349.2", claims)
            base_claim = next(args for args, kwargs in recorded if kwargs.get("cases") == ["PC-003.2", "S-203.11"])
            self.assertTrue(base_claim[1])
            s349_claim = next(args for args, kwargs in recorded if kwargs.get("cases") == ["S-349.2"])
            self.assertTrue(s349_claim[1])
            s349_details = next(kwargs["details"] for _, kwargs in recorded
                                if kwargs.get("cases") == ["S-349.2"])
            self.assertEqual(s349_details["secretSetup"]["failureStage"], "already_configured")
            self.assertTrue(s349_details["secretSetup"]["alreadyConfigured"])
            self.assertTrue(s349_details["correlationIdsDistinct"])
            self.assertNotIn(secret, json.dumps(s349_details))

    def test_base_claim_is_independent_of_secret_and_s349_claim_detects_leaks(self):
        runner = importlib.import_module("runner")
        secret = "doctor-test-secret-sentinel"
        scenarios = (
            (None, None, True),
            (secret, None, True),
            (secret, None, False),
            (secret, "json.stdout", True),
            (secret, "json.stderr", True),
            (secret, "human.stdout", True),
            (secret, "human.stderr", True),
        )
        for secret_value, leak_location, stored_at_active_version in scenarios:
            with self.subTest(secret_configured=secret_value is not None, leak_location=leak_location,
                              stored_at_active_version=stored_at_active_version):
                with tempfile.TemporaryDirectory(prefix="journey-doctor-claims-") as temp:
                    root = Path(temp)
                    platform, current = root / "platform", root / "platform/current"
                    active = platform / "versions" / "2.120.1"
                    active.mkdir(parents=True)
                    current.symlink_to(Path("versions") / "2.120.1")
                    receipt = current / ".kb/v2/receipt.json"
                    project, note = root / "project", root / "project/note.txt"
                    secret_state = active / runner.layout_value(
                        "sharedRuntimePaths.kb_v2_secret-state_json.platformPath")
                    decoy_secret_state = platform / runner.layout_value(
                        "sharedRuntimePaths.kb_v2_secret-state_json.statePath")
                    receipt.parent.mkdir(parents=True)
                    secret_state.parent.mkdir(parents=True, exist_ok=True)
                    decoy_secret_state.parent.mkdir(parents=True, exist_ok=True)
                    project.mkdir()
                    receipt.write_text('{"receipt":"test"}', encoding="utf-8")
                    note.write_bytes(b"project remains intact\n")
                    env = {}
                    if secret_value:
                        env["KB_JOURNEY_DOCTOR_SECRET"] = secret_value
                        stored_state = secret_state if stored_at_active_version else decoy_secret_state
                        stored_state.write_text(json.dumps({
                            "schema": 2, "generation": 1,
                            "requirements": {"gateway.internalSecret": secret_value},
                        }), encoding="utf-8")
                        decoy_secret_state.write_text(json.dumps({
                            "schema": 2, "generation": 1,
                            "requirements": {"gateway.internalSecret": "different-decoy-value"},
                        }), encoding="utf-8")
                    hint = "Run `kb-create install` to create the platform, then retry `kb-create doctor`."
                    human_text = (
                        "KB_INSTALL_RECEIPT_UNAVAILABLE: No active installation receipt was found.\n"
                        f"    ↳ Hint: {hint}\n    ↳ correlationId: human-corr-test\n"
                    )
                    json_error = {"ok": False, "error": {
                        "code": "KB_INSTALL_RECEIPT_UNAVAILABLE",
                        "message": "No active installation receipt was found.",
                        "hint": hint, "correlationId": "json-corr-test"}}
                    json_stdout = json.dumps(json_error)
                    json_stderr = ""
                    human_stdout, human_stderr = human_text, ""
                    if leak_location == "json.stdout":
                        json_error["meta"] = {"diagnosticFixture": secret_value}
                        json_stdout = json.dumps(json_error)
                    elif leak_location == "json.stderr":
                        json_stderr = f"debug value: {secret_value}\n"
                    elif leak_location == "human.stdout":
                        human_stdout += f"debug value: {secret_value}\n"
                    elif leak_location == "human.stderr":
                        human_stderr = f"debug value: {secret_value}\n"
                    responses = [
                        (subprocess.CompletedProcess(["doctor", "--json"], 1, json_stdout, json_stderr), 0.0),
                        (subprocess.CompletedProcess(["doctor"], 1, human_stdout, human_stderr), 0.0),
                        (subprocess.CompletedProcess(["doctor", "--json"], 0, json.dumps({"ok": True, "data": {
                            "installed": True, "running": True, "reachable": True, "platform": {"ok": True}}}), ""), 0.0),
                    ]
                    failures, recorded = [], []
                    with (patch.object(runner, "PLATFORM", platform),
                          patch.object(runner, "PLATFORM_CURRENT", current),
                          patch.object(runner, "PROJECT", project),
                          patch.object(runner, "run", side_effect=responses),
                          patch.object(runner, "fail", side_effect=failures.append),
                          patch.object(runner, "record_case", side_effect=lambda *args, **kwargs:
                                       recorded.append((args, kwargs)))):
                        runner.verify_broken_install_doctor("kb-create", env)
                    self.assertEqual(failures, [])
                    base = next(args for args, kwargs in recorded if kwargs.get("cases") == ["PC-003.2", "S-203.11"])
                    s349 = next(args for args, kwargs in recorded if kwargs.get("cases") == ["S-349.2"])
                    self.assertTrue(base[1])
                    self.assertEqual(s349[1], bool(secret_value) and stored_at_active_version
                                     and leak_location is None)


class DoctorStackTraceDetectionTests(unittest.TestCase):
    def test_detects_python_javascript_and_go_stack_frames_without_flagging_hints_or_paths(self):
        runner = importlib.import_module("runner")
        for output in (
            "Traceback (most recent call last):\n  File \"doctor.py\", line 3\n",
            "Error: failed\n    at Object.check (/app/doctor.js:12:4)\n",
            "goroutine 1 [running]:\nexample.com/kb/doctor.check()\n\t/app/doctor.go:42 +0x2a\n",
            "example.com/kb/doctor.check()\n\t/app/doctor.go:42 +0x2a\n",
        ):
            with self.subTest(output_kind=output.splitlines()[0]):
                self.assertTrue(runner.contains_stack_trace(output))

        for output in (
            "Hint: check /tmp/doctor.go:42 before rerunning the command.\n",
            "Next: run `kb-create install`, then retry `kb-create doctor`.\n",
            "The file /tmp/doctor.js:12:4 remains unchanged.\n",
        ):
            with self.subTest(output_kind=output.splitlines()[0]):
                self.assertFalse(runner.contains_stack_trace(output))


class JourneyNativePortOwnershipTests(unittest.TestCase):
    # case: S-261.2
    def test_gateway_listener_check_uses_only_receipt_port_and_owned_process_metadata(self):
        runner = importlib.import_module("runner")
        with tempfile.TemporaryDirectory(prefix="journey-native-owner-") as temporary:
            root = Path(temporary)
            current = root / "current"
            receipt = current / ".kb/v2/receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text(json.dumps({"plan": {"host": {
                "healthUrl": "http://127.0.0.1:41417/health",
            }}}))
            responses = {
                "lsof": subprocess.CompletedProcess([], 0, "p4242\nn*:41417\n", ""),
                "ps": subprocess.CompletedProcess([], 0, f"{root}/platform/current/.kb/v2/bin/kb-host\n", ""),
                "cwd": subprocess.CompletedProcess([], 0, f"p4242\nfcwd\nn{root}/platform/current\n", ""),
            }
            calls = []

            def invoke(args, **_kwargs):
                calls.append(args)
                if args[0] == "lsof" and "-iTCP:41417" in args:
                    return responses["lsof"], 0.0
                if args[0] == "ps":
                    return responses["ps"], 0.0
                if args[0] == "lsof":
                    return responses["cwd"], 0.0
                raise AssertionError(f"unexpected process query: {args}")

            with patch.object(runner, "PLATFORM", root / "platform"), \
                 patch.object(runner, "PLATFORM_CURRENT", current), \
                 patch.object(runner, "run", side_effect=invoke), \
                 patch.object(runner, "fail") as failure:
                runner.verify_listener_ownership()

            self.assertEqual(failure.call_count, 0)
            self.assertIn(["lsof", "-nP", "-iTCP:41417", "-sTCP:LISTEN", "-Fpn"], calls)
            self.assertFalse(any(args[0] == "ss" for args in calls))

    # case: S-261.2
    def test_unrelated_listeners_are_not_counted_as_platform_owned(self):
        runner = importlib.import_module("runner")
        process_details = {
            "100": ("unrelated-service", "/tmp/unrelated"),
            "200": ("kb-host", "/tmp/platform/current/.kb/v2/bin"),
        }
        with patch.object(runner, "_listener_pids_for_port", return_value={"100", "200"}), \
             patch.object(runner, "_listener_process_details",
                          side_effect=lambda pid: process_details[pid]):
            owned = runner.platform_listener_pids(4000, Path("/tmp/platform"))
        self.assertEqual(owned, {"200"})

    # case: S-261.2
    def test_native_host_probe_refuses_foreign_gateway_before_cli_or_http_contact(self):
        runner = importlib.import_module("runner")
        with tempfile.TemporaryDirectory(prefix="journey-foreign-gateway-") as temporary:
            current = Path(temporary) / "platform/current"
            receipt = current / ".kb/v2/receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text(json.dumps({"plan": {"host": {
                "healthUrl": "http://127.0.0.1:41417/health",
            }}}))
            with patch.object(runner, "PLATFORM", Path(temporary) / "platform"), \
                 patch.object(runner, "PLATFORM_CURRENT", current), \
                 patch.object(runner, "_listener_pids_for_port", return_value={"4321"}), \
                 patch.object(runner, "_listener_process_details",
                              return_value=("user-kb-dev-gateway", "/Users/example/kb-dev")), \
                 patch.object(runner, "run") as contacted:
                failure = runner.host_running_probe({}, "/temporary/kb-create")
            self.assertIn("refusing to contact Gateway", failure)
            contacted.assert_not_called()

    # case: S-261.2
    def test_native_host_probe_rejects_receipt_port_other_than_fixed_gateway_before_contact(self):
        runner = importlib.import_module("runner")
        with patch.object(runner, "BASE_ENV", {"KB_JOURNEY_NATIVE_ROOT": "/tmp/native-run"}), \
             patch.object(runner, "platform_gateway_port", return_value=41417), \
             patch.object(runner, "_listener_pids_for_port") as listeners, \
             patch.object(runner, "run") as contacted:
            failure = runner.host_running_probe({}, "/temporary/kb-create")
        self.assertIn("requires the installed Gateway receipt to bind port 4000", failure)
        listeners.assert_not_called()
        contacted.assert_not_called()

    def test_installed_candidate_digest_is_read_from_receipt_plan_before_teardown(self):
        runner = importlib.import_module("runner")
        with tempfile.TemporaryDirectory(prefix="journey-receipt-digest-") as temporary:
            receipt = Path(temporary) / "receipt.json"
            receipt.write_text(json.dumps({"plan": {"releaseDigest": "F" * 64}}))
            self.assertEqual(runner.installed_receipt_release_digest(receipt), "f" * 64)
            receipt.write_text(json.dumps({"releaseDigest": "f" * 64}))
            with self.assertRaisesRegex(ValueError, "receipt plan"):
                runner.installed_receipt_release_digest(receipt)

    def test_install_and_apply_handoff_snapshot_must_match_saved_receipt(self):
        runner = importlib.import_module("runner")
        with tempfile.TemporaryDirectory(prefix="journey-apply-receipt-") as temporary:
            current = Path(temporary) / "current"
            receipt_path = current / ".kb/v2/receipt.json"
            receipt_path.parent.mkdir(parents=True)
            digest = "f" * 64
            receipt_path.write_text(json.dumps({"plan": {"releaseDigest": digest}}))
            with patch.object(runner, "PLATFORM_CURRENT", current), \
                 patch.object(runner, "BASE_ENV", {"KB_JOURNEY_EXPECTED_RELEASE_DIGEST": digest}):
                self.assertEqual(runner.capture_installed_receipt_digest(
                    {"plan": {"releaseDigest": digest}}), digest)
                with self.assertRaisesRegex(ValueError, "does not match the installed receipt"):
                    runner.capture_installed_receipt_digest({"plan": {"releaseDigest": "a" * 64}})

    def test_native_install_plan_must_target_the_fixed_gateway_port(self):
        runner = importlib.import_module("runner")
        self.assertIsNone(runner.native_gateway_port_problem(
            {"plan": {"host": {"healthUrl": "http://127.0.0.1:4000/health"}}}))
        self.assertIn("requires Gateway port 4000", runner.native_gateway_port_problem(
            {"plan": {"host": {"healthUrl": "http://127.0.0.1:41417/health"}}}))
        self.assertIn("omitted a valid Gateway health port", runner.native_gateway_port_problem(
            {"plan": {"host": {"healthUrl": "not-a-url"}}}))

    def test_native_install_plan_gate_resolves_plan_before_apply(self):
        runner = importlib.import_module("runner")
        result = subprocess.CompletedProcess(
            ["kb-create", "plan"], 0,
            json.dumps({"ok": True, "data": {"plan": {"host": {
                "healthUrl": "http://127.0.0.1:41417/health"}}}}), "")
        with patch.object(runner, "run", return_value=(result, 0.0)) as invoke:
            problem = runner.native_install_plan_problem(
                ["/run/kb-create", "install", "--json", "--platform-root", "/run/platform"], {})
        self.assertIn("requires Gateway port 4000", problem)
        self.assertEqual(invoke.call_args.args[0][1], "plan")

    def test_listener_ownership_failure_is_returned_for_fail_closed_dispatch(self):
        runner = importlib.import_module("runner")
        with patch.object(runner, "platform_gateway_port", return_value=4000), \
             patch.object(runner, "_listener_pids_for_port", return_value={"4321"}), \
             patch.object(runner, "_listener_process_details",
                          return_value=("foreign-gateway", "/tmp/foreign")):
            problem = runner.verify_listener_ownership()
        self.assertIn("is not running from this platform root", problem)

    # case: S-261.2
    def test_native_pnpm_memory_probe_uses_host_process_table_without_procfs(self):
        runner = importlib.import_module("runner")
        process_table = subprocess.CompletedProcess(
            ["ps"], 0, "100  2048 /usr/bin/node /usr/local/bin/pnpm install\n"
                         "101  4096 /usr/bin/node other-command\n", "")
        with patch.object(runner, "Path", side_effect=lambda _path: type(
                "NoProcfs", (), {"is_dir": lambda _self: False})()), \
             patch.object(runner, "run_harness_command", return_value=process_table) as probe:
            measured = runner.sample_pnpm_rss(100)
        probe.assert_called_once_with(["ps", "-axo", "pid=,rss=,command="], timeout=5)
        self.assertEqual(measured, 2.0)
