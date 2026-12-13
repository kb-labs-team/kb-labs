from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from io import StringIO
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import select_from_cases
from select_from_cases import (installer_matrix_cases, read_coverage_result,
                               runners_for_case_selection,
                               claim_step_ids_for_area, claimed_release_step_ids, uncovered_step_ids_for_area,
                               selection_from_coverage, selectors_from_coverage)
from service_steps import Journey
from service_steps import FlowGraph
from journey_selection import JourneySelection
from select_from_cases import _case_declarations
from installed_fixture import configure_hermetic_cli_fixture, layout_value


def coverage(mode: str, *, source: str, kind: str = "journey", status: str = "active", release: bool = True):
    root = Path(__file__).resolve().parents[2]
    line = next(iter(_case_declarations(source, root)))
    return {
        "mode": mode,
        "cases": [{
            "id": "S-042",
            "area": "marketplace",
            "status": status,
            "release": release,
            "steps": [{"stepId": "S-042.1", "claims": [{"source": source, "kind": kind, "line": line}]}],
        }],
    }


class CaseJourneySelectionTests(unittest.TestCase):
    def test_selection_only_prerequisites_do_not_gate_cross_runner_step_execution(self):
        journey = Journey("local", "cross-runner-selection-prerequisite")
        ran = []
        result = journey.step("early Studio owner", "studio", lambda: ran.append(True),
                              cases=["S-120.1"], selection_requires=("step:Studio shell",))

        self.assertEqual(result.status, "PASS")
        self.assertEqual(ran, [True])
        self.assertNotIn("requires", result.details or {})

    # case: S-262.19
    def test_shared_prerequisite_does_not_select_sibling_service_group(self):
        selection = JourneySelection(
            requested=("S-262.19",),
            claims=frozenset({"S-262.19"}),
            owning_steps={"candidate provenance": ("S-262.19",)},
            prerequisite_steps=frozenset({"candidate provenance"}),
            prerequisite_flows=frozenset(),
            capabilities=frozenset(),
            runner_selector="service-local:explore",
            requested_runners="service-local:explore",
        )
        groups = {
            "selected": {"capabilities": {"selected"}, "cases": ("S-262.19",),
                         "steps": ("candidate provenance",)},
            "sibling": {"capabilities": {"adapter"}, "cases": (),
                        "steps": ("candidate provenance",)},
        }
        journey = Journey("local", "shared-prerequisite-selection", selection=selection)
        graph = FlowGraph(journey, {name: () for name in groups}, groups=groups)
        sibling_calls = []

        result = graph.flow("unrelated sibling flow", "sibling", "adapter",
                            lambda: sibling_calls.append("ran"), cases=["S-054.1"],
                            record_empty_success=False)

        self.assertEqual(result, "SKIPPED")
        self.assertEqual(sibling_calls, [])
        self.assertNotIn("sibling", graph.selected_groups)

    # case: S-262.18
    def test_product_area_selects_active_qa_cases_by_catalog_area(self):
        marketplace = {"mode": "local", "cases": [
            {"id": "S-010", "area": "marketplace", "status": "active", "steps": [
                {"stepId": "S-010.1", "claims": [{"kind": "journey", "source": "e2e/journey/runner.py"}]},
            ]},
            {"id": "S-268", "area": "marketplace", "status": "active", "steps": [
                {"stepId": "S-268.1", "claims": [{"kind": "journey", "source": "e2e/journey/marketplace_steps.py"}]},
                {"stepId": "S-268.2", "claims": [{"kind": "journey", "source": "e2e/journey/marketplace_steps.py"}]},
            ]},
            {"id": "S-026", "area": "marketplace", "status": "active", "steps": [
                {"stepId": "S-026.1", "claims": []},
            ]},
            {"id": "S-047", "area": "marketplace", "status": "planned"},
            {"id": "S-120", "area": "studio", "status": "active", "steps": [
                {"stepId": "S-120.1", "claims": [{"kind": "journey", "source": "e2e/studio/scenarios/default/cases/studio-first-tier.spec.ts"}]},
            ]},
        ]}
        secured = {"mode": "secured", "cases": [
            marketplace["cases"][0],
            {"id": "S-268", "area": "marketplace", "status": "active", "steps": [
                marketplace["cases"][1]["steps"][0],
                {"stepId": "S-268.2", "claims": []},
            ]},
            marketplace["cases"][2],
            {"id": "S-047", "area": "marketplace", "status": "planned"},
            marketplace["cases"][4],
        ]}

        self.assertEqual(claim_step_ids_for_area([marketplace, secured], "marketplace"),
                         ["S-010.1", "S-268.1", "S-268.2"])
        self.assertEqual(uncovered_step_ids_for_area([marketplace, secured], "marketplace"),
                         ["S-026.1"])
        self.assertEqual(claim_step_ids_for_area([marketplace, secured], "marketplace", "local"),
                         ["S-010.1", "S-268.1", "S-268.2"])
        self.assertEqual(uncovered_step_ids_for_area([marketplace, secured], "marketplace", "secured"),
                         ["S-026.1", "S-268.2"])
        self.assertEqual(claim_step_ids_for_area([marketplace, secured], "studio"), ["S-120.1"])
        with self.assertRaisesRegex(ValueError, "unknown or empty product area"):
            claim_step_ids_for_area([marketplace], "registry")
        with self.assertRaisesRegex(ValueError, "lowercase QA area slug"):
            claim_step_ids_for_area([marketplace], "Marketplace")
        broken = {"mode": "secured", "cases": [
            {"id": "S-010", "area": "platform-core", "status": "active"},
        ]}
        with self.assertRaisesRegex(ValueError, "inconsistent product areas"):
            claim_step_ids_for_area([marketplace, broken], "marketplace")

    # case: S-262.18
    def test_coverage_reader_attaches_areas_from_the_qa_case_catalog(self):
        def fake_cli(command, **_kwargs):
            if command[2:5] == ["qa", "cases", "list"]:
                payload = {"ok": True, "data": {"cases": [
                    {"id": "S-010", "area": "marketplace"},
                ]}}
            else:
                mode = command[command.index("--mode") + 1]
                payload = {"ok": True, "data": {"mode": mode, "cases": [
                    {"id": "S-010", "status": "active", "steps": []},
                ]}}
            return subprocess.CompletedProcess(command, 0, json.dumps(payload), "")

        with patch.object(select_from_cases, "run_hermetic_cli", side_effect=fake_cli):
            results = select_from_cases.coverage_results(Path("/workspace"))

        self.assertEqual([item["cases"][0]["area"] for item in results], ["marketplace", "marketplace"])

    # case: S-262.18
    def test_coverage_reader_keeps_active_catalog_cases_without_steps(self):
        def fake_cli(command, **_kwargs):
            if command[2:5] == ["qa", "cases", "list"]:
                payload = {"ok": True, "data": {"cases": [
                    {"id": "S-026", "area": "marketplace", "status": "active"},
                ]}}
            else:
                mode = command[command.index("--mode") + 1]
                payload = {"ok": True, "data": {"mode": mode, "cases": []}}
            return subprocess.CompletedProcess(command, 0, json.dumps(payload), "")

        with patch.object(select_from_cases, "run_hermetic_cli", side_effect=fake_cli):
            results = select_from_cases.coverage_results(Path("/workspace"))

        for mode in results:
            self.assertEqual(mode["cases"], [{
                "id": "S-026", "area": "marketplace", "status": "active", "steps": [],
            }])
        self.assertEqual(uncovered_step_ids_for_area(results, "marketplace"), [])

    def test_commit_default_and_registry_lane_step_graphs_are_disjoint(self):
        root = Path(__file__).resolve().parents[2]
        source = "e2e/journey/marketplace_steps.py"
        declarations = _case_declarations(source, root)

        def coverage_for(case_id: str, step_ids: set[str], release: bool) -> dict:
            steps = []
            for step_id in sorted(step_ids):
                lines = [line for line, declaration in declarations.items()
                         if step_id in declaration.get("cases", ())]
                self.assertTrue(lines, f"{step_id} has no journey declaration in {source}")
                steps.append({"stepId": step_id, "claims": [{
                    "kind": "journey", "source": source, "line": lines[0],
                }]})
            return {"mode": "local", "cases": [{
                "id": case_id, "status": "active", "release": release, "steps": steps,
            }]}

        default = selection_from_coverage(
            [coverage_for("S-047", {"S-047.1"}, release=True)], "S-047.1")
        registry_steps = {f"S-268.{number}" for number in range(1, 9)}
        registry = selection_from_coverage(
            [coverage_for("S-268", registry_steps, release=False)], ",".join(sorted(registry_steps)))

        self.assertEqual(default["steps"], ["S-047.1"])
        self.assertNotIn("marketplace-registry", default["composeProfiles"])
        self.assertEqual(set(registry["steps"]), registry_steps)
        self.assertEqual(registry["runners"], ["service-marketplace-registry:local"])
        self.assertEqual(registry["composeProfiles"], ["marketplace-registry"])

        from service_runner import service_selection_groups
        default_groups = service_selection_groups(runner_selector="service-local:explore")
        registry_groups = service_selection_groups(runner_selector="service-marketplace-registry:local")
        default_lifecycle = set(default_groups["marketplace-lifecycle"].get("cases", ()))
        registry_lifecycle = set(registry_groups["marketplace-lifecycle"].get("cases", ()))
        default_registry = set(default_groups["marketplace-registry"].get("cases", ()))
        registry_registry = set(registry_groups["marketplace-registry"].get("cases", ()))
        registry_adapter = set(registry_groups["adapters"].get("cases", ()))
        self.assertIn("S-047.1", default_lifecycle)
        self.assertNotIn("S-268.1", default_lifecycle)
        self.assertNotIn("S-268.1", registry_lifecycle)
        self.assertTrue(registry_steps <= registry_registry)
        self.assertNotIn("S-047.1", registry_registry)
        self.assertFalse(registry_steps.intersection(registry_adapter))
        selection = JourneySelection(
            requested=tuple(sorted(registry_steps)),
            claims=frozenset(registry_steps),
            owning_steps={name: tuple(cases) for name, cases in registry["selectedOwningSteps"].items()},
            prerequisite_steps=frozenset(registry["prerequisiteSteps"]),
            prerequisite_flows=frozenset(registry["prerequisiteFlows"]),
            capabilities=frozenset(registry["capabilities"]),
            runner_selector=registry["runners"][0],
            requested_runners=registry["runners"][0],
        )
        journey = Journey("local", "registry-selection-excludes-adapters", selection=selection)
        graph = FlowGraph(journey, {name: spec["depends_on"] for name, spec in registry_groups.items()},
                          groups=registry_groups)
        adapter_calls = []
        adapter_flow = graph.flow(
            "adapter defaults flow", "adapters", "adapter", lambda: adapter_calls.append("ran"),
            cases=["S-054.1", "S-048.1"], record_empty_success=False,
        )
        self.assertEqual(adapter_flow, "SKIPPED")
        self.assertEqual(adapter_calls, [])
        # Imported declaration closure must not accidentally claim the unrelated MCP case.
        for cases in (default_lifecycle, registry_lifecycle, default_registry, registry_registry,
                      registry_adapter):
            self.assertNotIn("S-140.1", cases)

    def test_hermetic_fixture_stages_declared_lock_at_its_shared_root(self):
        repository = Path(__file__).resolve().parents[2]
        lock_path = Path(layout_value("versionStatePaths.kb_marketplace_lock"))
        with tempfile.TemporaryDirectory(prefix="journey-hermetic-fixture-") as temporary:
            home = Path(temporary) / "home"
            env = configure_hermetic_cli_fixture(home, env={}, workspace_root=repository)
            platform_root = Path(env["KB_PLATFORM_ROOT"])
            project_root = Path(env["KB_PROJECT_ROOT"])

            self.assertEqual(platform_root, project_root)
            self.assertEqual((platform_root / lock_path).read_bytes(),
                             (repository / lock_path).read_bytes())

    # case: S-203.1
    def test_coverage_cli_reader_requires_success_envelope(self):
        self.assertEqual(read_coverage_result(
            subprocess.CompletedProcess(["kb", "qa", "coverage", "show"], 0, '{"ok":true,"data":{"mode":"local","cases":[]}}', ""),
        ), {"mode": "local", "cases": []})
        for stdout, returncode in (
            ('{"mode":"local","cases":[]}', 0),
            ('{"ok":false,"error":{"code":"KB_TEST","message":"failed"}}', 1),
            ('{"ok":true,"data":{}}', 1),
        ):
            with self.subTest(stdout=stdout, returncode=returncode), self.assertRaises(ValueError):
                read_coverage_result(subprocess.CompletedProcess(["kb", "qa", "coverage", "show"], returncode, stdout, ""))

    def test_selector_runs_coverage_without_caller_home_or_platform_overrides(self):
        with tempfile.TemporaryDirectory() as caller_home:
            captured = []

            def invoke(command, **options):
                if command[2:5] == ["qa", "cases", "list"]:
                    return subprocess.CompletedProcess(command, 0, json.dumps({
                        "ok": True, "data": {"cases": [{"id": "S-042", "area": "quality"}]},
                    }), "")
                captured.append(options["env"])
                mode = command[command.index("--mode") + 1]
                return subprocess.CompletedProcess(command, 0, json.dumps({
                    "ok": True, "data": {"mode": mode, "cases": [{
                        "id": "S-042", "status": "active", "release": True,
                        "steps": [{"stepId": "S-042.1", "claims": [{
                            "kind": "journey", "source": "e2e/journey/service_runner.py",
                            "line": next(iter(_case_declarations(
                                "e2e/journey/service_runner.py", Path(__file__).resolve().parents[2]))),
                        }]}],
                    }]},
                }), "")

            output = StringIO()
            real_is_file = Path.is_file
            workspace_cli = Path(__file__).resolve().parents[2] / "cli/bin/dist/bin.js"
            def fixture_is_file(path):
                return True if Path(path) == workspace_cli else real_is_file(path)
            with patch.dict(os.environ, {
                "HOME": caller_home,
                "KB_HOME": "/caller/kb-home",
                "KB_PLATFORM_ROOT": "/caller/platform",
                "KB_NET_OFFSET": "731",
                "KB_JOURNEY_CASES": "S-042",
            }, clear=False), patch("hermetic_cli.run_command", side_effect=invoke), \
                    patch("hermetic_cli.Path.is_file", autospec=True, side_effect=fixture_is_file), \
                    patch("installed_fixture.write_local_access_mode",
                          side_effect=lambda platform_root, _source_config: platform_root), \
                    redirect_stdout(output):
                self.assertEqual(select_from_cases.main(), 0)

            self.assertEqual(len(captured), 2)
            for child_env in captured:
                self.assertNotEqual(child_env["HOME"], caller_home)
                self.assertFalse(Path(child_env["HOME"]).exists())
                self.assertEqual(Path(child_env["KB_HOME"]), Path(child_env["HOME"]) / ".kb")
                self.assertEqual(Path(child_env["KB_PLATFORM_ROOT"]), Path(child_env["HOME"]) / "platform")
                self.assertNotIn("KB_NET_OFFSET", child_env)
            owner_line = next(iter(_case_declarations(
                "e2e/journey/service_runner.py", Path(__file__).resolve().parents[2])))
            self.assertEqual(json.loads(output.getvalue()), {
                "selection": ["S-042"], "steps": ["S-042.1"],
                "owners": {"service-local:explore": ["S-042.1"],
                           "service-secured:explore": ["S-042.1"]},
                "runners": ["service-local:explore", "service-secured:explore"],
                "prerequisiteSteps": [], "prerequisiteFlows": [],
                "stepSources": ["e2e/journey/service_runner.py"], "capabilities": ["gateway"],
                "composeProfiles": [],
                "selectedOwningSteps": {"platform readiness (gateway + baseline project and selected services)": ["S-042.1"]},
                "selectedOwningStepsByRunner": {
                    "service-local:explore": {
                        "platform readiness (gateway + baseline project and selected services)": ["S-042.1"]},
                    "service-secured:explore": {
                        "platform readiness (gateway + baseline project and selected services)": ["S-042.1"]},
                },
                "selectedOwningSourcesByRunner": {
                    "service-local:explore": {
                        "platform readiness (gateway + baseline project and selected services)": {
                            "S-042.1": [f"e2e/journey/service_runner.py:{owner_line}"]}},
                    "service-secured:explore": {
                        "platform readiness (gateway + baseline project and selected services)": {
                            "S-042.1": [f"e2e/journey/service_runner.py:{owner_line}"]}},
                },
                "selectedClaimOwners": {"platform readiness (gateway + baseline project and selected services)": ["S-042.1"]},
            })

    # case: S-262.8
    def test_selector_main_limits_case_owners_to_the_requested_batch_mode(self):
        def invoke(command, **_options):
            if command[2:5] == ["qa", "cases", "list"]:
                return subprocess.CompletedProcess(command, 0, json.dumps({
                    "ok": True, "data": {"cases": [{"id": "S-042", "area": "quality"}]},
                }), "")
            mode = command[command.index("--mode") + 1]
            payload = {"ok": True, "data": coverage(
                mode, source="e2e/journey/secured_connection_steps.py")}
            return subprocess.CompletedProcess(command, 0, json.dumps(payload), "")

        output = StringIO()
        with patch.dict(os.environ, {
                "KB_JOURNEY_CASES": "S-042.1",
                "KB_JOURNEY_SELECTION_MODE": "local",
                "KB_JOURNEY_ONLY": "",
        }, clear=False), patch.object(select_from_cases, "run_hermetic_cli", side_effect=invoke), redirect_stdout(output):
            self.assertEqual(select_from_cases.main(), 0)

        self.assertEqual(json.loads(output.getvalue())["runners"], ["agent:commit"])

    def test_selector_failure_includes_decoded_cli_error_envelope(self):
        failure = {"ok": False, "error": {
            "code": "KB_CONFIG_INVALID",
            "message": "Saved authentication file .kb/credentials.json is invalid.",
            "hint": "Run \"kb auth login\" to replace the saved authentication data, then retry the command.",
        }}

        def invoke(command, **_options):
            if command[2:5] == ["qa", "cases", "list"]:
                return subprocess.CompletedProcess(command, 0, json.dumps({
                    "ok": True, "data": {"cases": [{"id": "S-042", "area": "quality"}]},
                }), "")
            return subprocess.CompletedProcess(command, 1, json.dumps(failure), "")

        with patch.object(select_from_cases, "run_hermetic_cli", side_effect=invoke), patch.dict(
            os.environ, {"KB_JOURNEY_CASES": "S-042"}, clear=False,
        ):
            with self.assertRaisesRegex(ValueError, "KB_CONFIG_INVALID; Saved authentication file") as raised:
                select_from_cases.main()
        self.assertIn("hint: Run \"kb auth login\"", str(raised.exception))

    def test_selects_only_entry_points_with_active_release_journey_claims(self):
        results = [
            coverage("local", source="e2e/journey/service_runner.py"),
            coverage("secured", source="e2e/journey/service_runner.py"),
            coverage("local", source="e2e/journey/runner.py", kind="unit"),
            coverage("local", source="e2e/journey/runner.py", status="historical"),
            coverage("local", source="e2e/journey/runner.py", release=False),
        ]
        self.assertEqual(selectors_from_coverage(results), ["service-local:explore", "service-secured:explore"])
        self.assertEqual(installer_matrix_cases(results), [
            {"selector": "service-local:explore", "mode": "local"},
            {"selector": "service-secured:explore", "mode": "secured"},
        ])

    def test_planned_release_claims_can_be_selected_to_collect_installed_evidence(self):
        planned = coverage("local", source="e2e/journey/service_runner.py",
                           status="planned", release=True)

        self.assertEqual(selectors_from_coverage([planned]), ["service-local:explore"])
        selected = selection_from_coverage([planned], "S-042.1", mode="local")
        self.assertEqual(selected["steps"], ["S-042.1"])
        self.assertEqual(selected["runners"], ["service-local:explore"])

    def test_native_release_selection_uses_claimed_steps_without_weakening_full_case_coverage(self):
        root = Path(__file__).resolve().parents[2]
        source = "e2e/journey/installer_case_steps.py"
        line = next(line for line, declaration in _case_declarations(source, root).items()
                    if "S-353.2" in (declaration.get("cases") or ()))
        partial = {"mode": "local", "cases": [{
            "id": "S-353", "status": "planned", "release": True,
            "steps": [
                {"stepId": "S-353.1", "claims": []},
                {"stepId": "S-353.2", "claims": [{
                    "kind": "journey", "source": source, "line": line,
                }]},
                {"stepId": "S-353.3", "claims": []},
            ],
        }]}

        self.assertEqual(claimed_release_step_ids([partial], "local"), ["S-353.2"])
        selected = selection_from_coverage([partial], "S-353.2", mode="local", requested_runners="")
        self.assertEqual(selected["runners"], ["service-local:explore"])
        with self.assertRaisesRegex(ValueError, r"case S-353 includes unclaimed steps.*S-353\.1.*S-353\.3"):
            selection_from_coverage([partial], "S-353", mode="local", requested_runners="")
        output = StringIO()
        with patch.object(select_from_cases, "coverage_results", return_value=[partial]), \
             patch.object(sys, "argv", ["select_from_cases.py", "--claimed-release-step-ids", "local"]), \
             redirect_stdout(output):
            self.assertEqual(select_from_cases.main(), 0)
        self.assertEqual(output.getvalue().strip(), "S-353.2")

    def test_s347_restart_claim_resolves_to_service_runner_only(self):
        root = Path(__file__).resolve().parents[2]
        sources = (
            "e2e/journey/analytics_steps.py",
            "e2e/journey/runner.py",
            "e2e/journey/service_runner.py",
        )
        claims = []
        for source in sources:
            line = next(line for line, declaration in _case_declarations(source, root).items()
                        if "S-347.2" in (declaration.get("cases") or ()))
            claims.append({"kind": "journey", "source": source, "line": line})
        case = {"id": "S-347", "status": "planned", "release": True, "steps": [{
            "stepId": "S-347.2", "claims": claims,
        }]}

        selected = selection_from_coverage([{"mode": "local", "cases": [case]}],
                                           "S-347.2", mode="local")
        self.assertEqual(selected["runners"], ["service-local:explore"])

    def test_planned_nonrelease_claims_remain_unselectable(self):
        planned = coverage("local", source="e2e/journey/service_runner.py",
                           status="planned", release=False)

        self.assertEqual(selectors_from_coverage([planned]), [])
        with self.assertRaisesRegex(ValueError, "unknown or unclaimed"):
            selection_from_coverage([planned], "S-042.1", mode="local")

    def test_selects_the_installer_entry_point_for_a_journey_claim(self):
        self.assertEqual(
            selectors_from_coverage([coverage("local", source="e2e/journey/runner.py")]),
            ["agent:commit"],
        )

    # case: S-262.8
    def test_partial_batch_runners_follow_selected_claim_owners_by_mode(self):
        results = [
            coverage("local", source="e2e/journey/secured_connection_steps.py"),
            coverage("secured", source="e2e/journey/secured_connection_steps.py"),
        ]

        self.assertEqual(runners_for_case_selection(results, "S-042.1", "local"), ["agent:commit"])
        self.assertEqual(runners_for_case_selection(results, "S-042.1", "secured"),
                         ["agent-secured:commit"])

    # case: S-262.8
    def test_partial_batch_filters_claims_owned_by_different_modes(self):
        source = "e2e/journey/service_runner.py"
        root = Path(__file__).resolve().parents[2]
        declarations = _case_declarations(source, root)
        local_line = next(line for line, declaration in declarations.items()
                          if "S-045.4" in declaration.get("cases", ()))
        secured_line = next(line for line, declaration in declarations.items()
                            if "S-045.5" in declaration.get("cases", ()))
        results = []
        for mode in ("local", "secured"):
            results.append({
                "mode": mode,
                "cases": [{
                    "id": "S-045",
                    "status": "active",
                    "release": True,
                    "steps": [
                        {"stepId": "S-045.4", "claims": [{
                            "source": source, "kind": "journey", "line": local_line,
                        }]},
                        {"stepId": "S-045.5", "claims": [{
                            "source": source, "kind": "journey", "line": secured_line,
                        }]},
                    ],
                }],
            })

        self.assertEqual(runners_for_case_selection(results, "S-045.4,S-045.5", "local"),
                         ["service-local:explore"])
        self.assertEqual(runners_for_case_selection(results, "S-045.4,S-045.5", "secured"),
                         ["service-secured:explore"])

    # case: S-262.8
    def test_partial_batch_mode_without_selected_owners_returns_empty(self):
        self.assertEqual(runners_for_case_selection(
            [coverage("local", source="e2e/journey/secured_connection_steps.py")], "S-042.1", "secured"), [])

    # case: S-262.8
    def test_selected_project_studio_claim_keeps_its_local_runner_and_owning_step(self):
        root = Path(__file__).resolve().parents[2]
        source = "e2e/journey/runner.py"
        line = next(line for line, declaration in _case_declarations(source, root).items()
                    if "S-120.1" in (declaration.get("cases") or ()))
        case = {"id": "S-120", "status": "active", "steps": [{
            "stepId": "S-120.1", "claims": [
                {"kind": "journey", "source": source, "line": line},
                {"kind": "e2e", "source": "e2e/studio/scenarios/default/cases/studio-first-tier.spec.ts"},
            ],
        }]}
        results = [{"mode": mode, "cases": [case]} for mode in ("local", "secured")]

        local = selection_from_coverage(results, "S-120.1", mode="local", requested_runners="")
        self.assertEqual(local["runners"], ["service-local:explore"])
        self.assertEqual(local["selectedClaimOwners"], {"Studio dashboard with selected project": ["S-120.1"]})
        self.assertIn("studio-project-dashboard", local["capabilities"])
        self.assertEqual(local["prerequisiteSteps"], [])
        self.assertNotIn("Studio late browser verdict", local["prerequisiteSteps"])
        self.assertNotIn("Studio workflow history with empty Project B", local["prerequisiteSteps"])
        self.assertEqual(runners_for_case_selection(results, "S-120.1", "secured"), [])
    def test_studio_workflow_table_claim_has_literal_owner_and_late_browser_prerequisite(self):
        root = Path(__file__).resolve().parents[2]
        source = "e2e/journey/runner.py"
        line = next(line for line, declaration in _case_declarations(source, root).items()
                    if "S-122.1" in (declaration.get("cases") or ()))
        case = {"id": "S-122", "status": "active", "steps": [{
            "stepId": "S-122.1", "claims": [
                {"kind": "journey", "source": source, "line": line},
                {"kind": "e2e", "source": "e2e/studio/scenarios/default/cases/analytics.spec.ts"},
            ],
        }]}
        results = [{"mode": mode, "cases": [case]} for mode in ("local", "secured")]
        for mode in ("local", "secured"):
            with self.subTest(mode=mode):
                selection = selection_from_coverage(results, "S-122.1", mode=mode)
                self.assertEqual(selection["selectedClaimOwners"], {
                    "Studio workflow run list shows project scope and completion time": ["S-122.1"],
                })
                self.assertIn("Studio late browser verdict", selection["prerequisiteSteps"])
                self.assertIn("Studio shell", selection["prerequisiteSteps"])
                self.assertIn("install plugin cron fixture", selection["prerequisiteSteps"])
                self.assertIn("inspect failed step and error", selection["prerequisiteSteps"])
                self.assertIn("verify terminal status and submitted input", selection["prerequisiteSteps"])
                self.assertIn("Studio project attachment isolation with empty Project A",
                              selection["prerequisiteSteps"])
                self.assertIn("Studio workflow history with empty Project B",
                              selection["prerequisiteSteps"])

    def test_s347_studio_analytics_selects_installed_api_fixture_and_browser_owner(self):
        root = Path(__file__).resolve().parents[2]
        source = "e2e/journey/runner.py"
        line = next(line for line, declaration in _case_declarations(source, root).items()
                    if "S-347.1" in (declaration.get("cases") or ()))
        service_source = "e2e/journey/service_runner.py"
        service_line = next(line for line, declaration in _case_declarations(service_source, root).items()
                            if "S-347.1" in (declaration.get("cases") or ()))
        case = {"id": "S-347", "status": "active", "release": True, "steps": [{
            "stepId": "S-347.1", "claims": [
                {"kind": "journey", "source": source, "line": line},
                {"kind": "journey", "source": service_source, "line": service_line},
            ],
        }]}
        plan = selection_from_coverage([{"mode": "local", "cases": [case]}],
                                       "S-347.1", mode="local")
        self.assertEqual(plan["selectedClaimOwners"], {
            "Studio analytics overview shows local event totals after restart": ["S-347.1"],
        })
        self.assertIn("Studio late browser verdict", plan["prerequisiteSteps"])
        self.assertIn("analytics", plan["capabilities"])
        self.assertEqual(plan["runners"], ["service-local:explore"])
        self.assertEqual(plan["selectedOwningSourcesByRunner"]["service-local:explore"]
                         ["Studio analytics overview shows local event totals after restart"]["S-347.1"],
                         [f"{source}:{line}"])

        from service_runner import service_selection_groups
        analytics_cases = service_selection_groups(runner_selector="service-local:explore")["analytics"]["cases"]
        self.assertIn("S-347.1", analytics_cases)
        self.assertIn("S-347.2", analytics_cases)

    def test_s003_plugin_author_dynamic_record_routes_exact_case_owner(self):
        source = "e2e/journey/plugin_author_steps.py"
        root = Path(__file__).resolve().parents[2]
        declaration_line = next(line for line, declaration in _case_declarations(source, root).items()
                                if declaration.get("name") == "add plugin to project"
                                and "S-003.3" in (declaration.get("cases") or ()))
        plan = selection_from_coverage([{"mode": "local", "cases": [{
            "id": "S-003", "status": "active", "release": True,
            "steps": [{"stepId": "S-003.3", "claims": [{
                "kind": "journey", "source": source, "line": declaration_line,
            }]}],
        }]}], "S-003.3", mode="local")
        self.assertEqual(plan["selectedOwningStepsByRunner"]["agent:commit"]["add plugin to project"],
                         ["S-003.3"])
        self.assertEqual(plan["selectedOwningSourcesByRunner"]["agent:commit"]["add plugin to project"]
                         ["S-003.3"], [f"{source}:{declaration_line}"])
        from service_runner import service_selection_groups
        plugin_author = service_selection_groups(runner_selector="agent:commit")["plugin-author"]
        self.assertIn("S-003.3", plugin_author["cases"])
        self.assertIn("add plugin to project", plugin_author["steps"])

    def test_studio_typescript_claims_resolve_to_python_playwright_evidence_bridges(self):
        root = Path(__file__).resolve().parents[2]
        for claim, source in (("S-022.1", "e2e/studio/scenarios/default/cases/fresh-host.spec.ts"),
                              ("S-124.7", "e2e/studio/scenarios/default/cases/studio-first-tier.spec.ts")):
            with self.subTest(claim=claim):
                plan = selection_from_coverage([{"mode": "local", "cases": [{
                    "id": claim.split(".")[0], "status": "active", "release": True,
                    "steps": [{"stepId": claim, "claims": [{"kind": "journey", "source": source,
                                                                "line": 1}]}],
                }]}], claim, mode="local")
                owners = plan["selectedOwningStepsByRunner"]["service-local:explore"]
                source_map = plan["selectedOwningSourcesByRunner"]["service-local:explore"]
                owner = next(name for name, claims in owners.items() if claim in claims)
                source_identity = source_map[owner][claim][0]
                self.assertEqual(source_identity.split(":", 1)[0], "e2e/journey/runner.py")
                source_line = int(source_identity.rsplit(":", 1)[1])
                self.assertIn(claim, _case_declarations("e2e/journey/runner.py", root)[source_line]["cases"])

    def test_studio_case_owner_uses_its_own_tagged_result_when_late_suite_has_other_failures(self):
        from runner import studio_browser_case_outcome

        self.assertIsNone(studio_browser_case_outcome({
            "ran": True,
            "message": "an unrelated late Studio assertion failed",
            "case_results": {"S-122.1": True},
        }, "S-122.1"))
        self.assertIn("S-122.1", studio_browser_case_outcome({
            "ran": True,
            "message": "S-122.1 skipped",
            "case_results": {"S-122.1": False},
        }, "S-122.1") or "")
        self.assertTrue((studio_browser_case_outcome({"ran": False}, "S-122.1") or "").startswith(
            "BLOCKED:"))

    def test_flow_graph_owns_selection_queries_for_studio_phases(self):
        root = Path(__file__).resolve().parents[2]
        source = "e2e/journey/runner.py"
        line = next(line for line, declaration in _case_declarations(source, root).items()
                    if "S-046.1" in (declaration.get("cases") or ()))
        case = {"id": "S-046", "status": "active", "steps": [{
            "stepId": "S-046.1", "claims": [
                {"kind": "journey", "source": source, "line": line},
                {"kind": "e2e", "source": "e2e/studio/scenarios/default/cases/fresh-host.spec.ts"},
            ],
        }]}
        selected = selection_from_coverage(
            [{"mode": mode, "cases": [case]} for mode in ("local", "secured")],
            "S-046.1", mode="local")
        selection = JourneySelection(
            requested=tuple(selected["selection"]),
            claims=frozenset(selected["steps"]),
            owning_steps={name: tuple(ids) for name, ids in selected["selectedOwningSteps"].items()},
            prerequisite_steps=frozenset(selected["prerequisiteSteps"]),
            prerequisite_flows=frozenset(selected["prerequisiteFlows"]),
            capabilities=frozenset(selected["capabilities"]),
            runner_selector=selected["runners"][0],
            requested_runners="",
            completion_owners={name: tuple(ids)
                               for name, ids in selected["selectedClaimOwners"].items()},
        )
        graph = FlowGraph(Journey("local", "studio-selection-queries", selection=selection), {})
        self.assertTrue(graph.selects_steps("Studio project attachment isolation with empty Project A"))
        self.assertTrue(graph.selects_steps("Studio shell"))
        self.assertFalse(graph.selects_steps("Studio late browser verdict"))

    # case: S-262.8
    def test_studio_browser_claims_select_shell_and_plugin_cron_in_both_modes(self):
        root = Path(__file__).resolve().parents[2]
        source = "e2e/journey/runner.py"
        declarations = _case_declarations(source, root)
        line = next(line for line, declaration in declarations.items()
                    if "S-106.1" in (declaration.get("cases") or ()))
        case = {"id": "S-106", "status": "active", "steps": [{
            "stepId": "S-106.1", "claims": [{"kind": "journey", "source": source, "line": line}],
        }]}
        for mode in ("local", "secured"):
            with self.subTest(mode=mode):
                selection = selection_from_coverage([{"mode": mode, "cases": [case]}],
                                                    "S-106.1", mode=mode)
                if mode == "local":
                    self.assertEqual(selection["runners"], [])
                    self.assertEqual(selection["selectedClaimOwners"], {})
                    continue
                self.assertEqual(selection["runners"], ["service-secured:explore"])
                self.assertIn("Studio shell", selection["prerequisiteSteps"])
                self.assertIn("install plugin cron fixture", selection["prerequisiteSteps"])
                self.assertIn("inspect failed step and error", selection["prerequisiteSteps"])
                self.assertIn("start failing workflow", selection["prerequisiteSteps"])
                self.assertIn("discover installed project workflow definitions",
                              selection["prerequisiteSteps"])
                self.assertIn("Studio project attachment isolation with empty Project A",
                              selection["prerequisiteSteps"])
                self.assertIn("Studio late browser verdict", selection["prerequisiteSteps"])

    def test_empty_project_b_phase_has_a_real_owner_in_both_modes(self):
        root = Path(__file__).resolve().parents[2]
        source = "e2e/journey/runner.py"
        declarations = _case_declarations(source, root)
        line = next(line for line, declaration in declarations.items()
                    if "S-021.5" in (declaration.get("cases") or ()))
        case = {"id": "S-021", "status": "active", "steps": [{
            "stepId": "S-021.5", "claims": [{"kind": "journey", "source": source, "line": line}],
        }]}
        for mode in ("local", "secured"):
            with self.subTest(mode=mode):
                selection = selection_from_coverage([{"mode": mode, "cases": [case]}],
                                                    "S-021.5", mode=mode)
                self.assertEqual(selection["selectedClaimOwners"], {
                    "Studio workflow history with empty Project B": ["S-021.5"],
                })
                self.assertIn("Studio project attachment isolation with empty Project A",
                              selection["prerequisiteSteps"])
                self.assertIn("Studio shell", selection["prerequisiteSteps"])
                self.assertNotIn("Studio late browser verdict", selection["prerequisiteSteps"])

    def test_empty_project_attachment_phase_has_a_real_owner_in_both_modes(self):
        root = Path(__file__).resolve().parents[2]
        source = "e2e/journey/runner.py"
        declarations = _case_declarations(source, root)
        line = next(line for line, declaration in declarations.items()
                    if "S-046.1" in (declaration.get("cases") or ()))
        case = {"id": "S-046", "status": "active", "steps": [{
            "stepId": "S-046.1", "claims": [{"kind": "journey", "source": source, "line": line}],
        }]}
        for mode in ("local", "secured"):
            with self.subTest(mode=mode):
                selection = selection_from_coverage([{"mode": mode, "cases": [case]}],
                                                    "S-046.1", mode=mode)
                self.assertEqual(selection["selectedClaimOwners"], {
                    "Studio project attachment isolation with empty Project A": ["S-046.1"],
                })
                self.assertIn("Studio shell", selection["prerequisiteSteps"])
                self.assertNotIn("Studio late browser verdict", selection["prerequisiteSteps"])

    # case: S-196.5
    def test_s1965_uses_installed_studio_project_isolation_phase_in_both_modes(self):
        root = Path(__file__).resolve().parents[2]
        source = "e2e/journey/runner.py"
        line = next(line for line, declaration in _case_declarations(source, root).items()
                    if "S-196.5" in (declaration.get("cases") or ()))
        case = {"id": "S-196", "status": "active", "steps": [{
            "stepId": "S-196.5", "claims": [
                {"kind": "journey", "source": source, "line": line},
                {"kind": "e2e", "source": "e2e/studio/scenarios/default/cases/fresh-host.spec.ts"},
            ],
        }]}
        for mode in ("local", "secured"):
            with self.subTest(mode=mode):
                selection = selection_from_coverage([{"mode": mode, "cases": [case]}],
                                                    "S-196.5", mode=mode)
                self.assertEqual(selection["selectedClaimOwners"], {
                    "Studio project attachment isolation with empty Project A": ["S-196.5"],
                })
                self.assertIn("Studio shell", selection["prerequisiteSteps"])
                self.assertIn("install plugin cron fixture", selection["prerequisiteSteps"])
                self.assertNotIn("Studio late browser verdict", selection["prerequisiteSteps"])

    # case: S-262.8
    def test_s122_selection_keeps_the_late_browser_verdict_as_a_prerequisite(self):
        root = Path(__file__).resolve().parents[2]
        source = "e2e/journey/runner.py"
        line = next(line for line, declaration in _case_declarations(source, root).items()
                    if "S-122.1" in (declaration.get("cases") or ()))
        case = {"id": "S-122", "status": "active", "steps": [{
            "stepId": "S-122.1", "claims": [{"kind": "journey", "source": source, "line": line}],
        }]}
        plan = selection_from_coverage([{"mode": "local", "cases": [case]}],
                                       "S-122.1", mode="local")
        self.assertIn("Studio late browser verdict", plan["prerequisiteSteps"])
        selection = JourneySelection(
            requested=tuple(plan["selection"]), claims=frozenset(plan["steps"]),
            owning_steps={name: tuple(ids) for name, ids in plan["selectedOwningSteps"].items()},
            prerequisite_steps=frozenset(plan["prerequisiteSteps"]),
            prerequisite_flows=frozenset(plan["prerequisiteFlows"]),
            capabilities=frozenset(plan["capabilities"]), runner_selector=plan["runners"][0],
            requested_runners="",
            completion_owners={name: tuple(ids) for name, ids in plan["selectedClaimOwners"].items()},
        )
        journey = Journey("local", "studio-late-verdict", selection=selection)
        verdict = journey.step("Studio late browser verdict", "studio",
                               lambda: "Playwright assertion failed",
                               runners=("service-local:explore",))
        self.assertEqual(verdict.status, "FAIL")
        self.assertEqual(verdict.cases, [])
        self.assertEqual(verdict.step_id, "flow:Studio late browser verdict")

    def test_studio_browser_prerequisites_still_block_before_action(self):
        journey = Journey("local", "studio-browser-prerequisite-blocker")
        invoked = []
        graph = FlowGraph(journey, {"studio": ("host-running",)}, states={
            "host-running": {"passed": False, "evidence": "host stopped", "group": "host",
                             "step": "host probe", "mutation": "host shutdown", "claim": "no case claim"},
        })
        status = graph.flow("Studio browser journey", "studio", "studio",
                             lambda: invoked.append("ran"), cases=["S-106.1"])
        self.assertEqual(status, "BLOCKED")
        self.assertEqual(invoked, [])
        self.assertEqual(journey.steps[-1].status, "BLOCKED")

    # case: S-262.8
    def test_partial_batch_keeps_all_same_mode_claim_owners(self):
        source = "e2e/journey/installer_case_steps.py"
        root = Path(__file__).resolve().parents[2]
        line = next(line for line, declaration in _case_declarations(source, root).items()
                    if "S-187.11" in declaration.get("cases", ()))
        results = [{
            "mode": "local",
            "cases": [{
                "id": "S-187",
                "status": "active",
                "release": True,
                "steps": [{"stepId": "S-187.11", "claims": [{
                    "source": source, "kind": "journey", "line": line,
                }]}],
            }],
        }]
        self.assertEqual(runners_for_case_selection(
            results, "S-187.11", "local"),
            ["agent:commit", "service-local:explore"],
        )

    def test_rejects_unknown_coverage_modes(self):
        with self.assertRaisesRegex(ValueError, "unsupported QA coverage mode"):
            selectors_from_coverage([coverage("nightly", source="e2e/journey/service_runner.py")])

    def test_resolves_cases_and_steps_from_the_qa_claim_registry(self):
        source = "e2e/journey/service_runner.py"
        root = Path(__file__).resolve().parents[2]
        owner_name = "platform readiness (gateway + baseline project and selected services)"
        owner_line = next(declaration["line"] for declaration in _case_declarations(source, root).values()
                          if declaration.get("name") == owner_name)
        result = selection_from_coverage([
            coverage("local", source=source),
            coverage("secured", source=source),
        ], "S-042,S-042.1")
        self.assertEqual(result, {
            "selection": ["S-042", "S-042.1"], "steps": ["S-042.1"],
            "owners": {"service-local:explore": ["S-042.1"],
                       "service-secured:explore": ["S-042.1"]},
            "runners": ["service-local:explore", "service-secured:explore"],
            "prerequisiteSteps": [], "prerequisiteFlows": [],
            "stepSources": ["e2e/journey/service_runner.py"], "capabilities": ["gateway"],
            "composeProfiles": [],
            "selectedOwningSteps": {"platform readiness (gateway + baseline project and selected services)": ["S-042.1"]},
            "selectedOwningStepsByRunner": {
                "service-local:explore": {"platform readiness (gateway + baseline project and selected services)": ["S-042.1"]},
                "service-secured:explore": {"platform readiness (gateway + baseline project and selected services)": ["S-042.1"]},
            },
            "selectedOwningSourcesByRunner": {
                "service-local:explore": {
                    "platform readiness (gateway + baseline project and selected services)": {
                        "S-042.1": [f"{source}:{owner_line}"]}},
                "service-secured:explore": {
                    "platform readiness (gateway + baseline project and selected services)": {
                        "S-042.1": [f"{source}:{owner_line}"]}},
            },
            "selectedClaimOwners": {"platform readiness (gateway + baseline project and selected services)": ["S-042.1"]},
        })

    def test_rejects_unknown_case_or_step_id_by_name(self):
        with self.assertRaisesRegex(ValueError, "S-999"):
            selection_from_coverage([coverage("local", source="e2e/journey/service_runner.py")], "S-999")

    def test_case_selection_refuses_unclaimed_steps_before_runner_start(self):
        result = coverage("local", source="e2e/journey/service_runner.py")
        result["cases"][0]["id"] = "PC-002"
        result["cases"][0]["steps"].append({"stepId": "PC-002.4", "claims": []})
        with self.assertRaisesRegex(ValueError, r"PC-002.*unclaimed.*PC-002.4"):
            selection_from_coverage([result], "PC-002")

    def test_only_filters_resolved_runners_and_reports_omitted_owners(self):
        results = [
            coverage("local", source="e2e/journey/runner.py"),
            coverage("secured", source="e2e/journey/runner.py"),
        ]
        with patch.dict(os.environ, {"KB_JOURNEY_ONLY": "agent:commit,agent-secured:commit"}):
            resolved = selection_from_coverage(results, "S-042.1")
        self.assertEqual(resolved["runners"], ["agent-secured:commit", "agent:commit"])
        with patch.dict(os.environ, {"KB_JOURNEY_ONLY": "agent:commit"}):
            local = selection_from_coverage(results, "S-042.1")
        self.assertEqual(local["runners"], ["agent:commit"])
        with patch.dict(os.environ, {"KB_JOURNEY_ONLY": "service-local:explore"}):
            with self.assertRaisesRegex(ValueError, r"agent:commit owns S-042.1: KB_JOURNEY_CASES=S-042.1 KB_JOURNEY_ONLY=agent:commit"):
                selection_from_coverage(results, "S-042.1")

    def test_full_run_runner_plan_still_uses_all_active_claim_owners(self):
        results = [
            coverage("local", source="e2e/journey/runner.py"),
            coverage("secured", source="e2e/journey/runner.py"),
        ]
        self.assertEqual(selectors_from_coverage(results), ["agent-secured:commit", "agent:commit"])

    def test_agent_guidance_claim_owner_is_not_added_to_general_journey_sources(self):
        from dispatch_registry import runners_for_source

        self.assertEqual(runners_for_source("e2e/journey/runner.py", "local"), {"agent:commit"})
        self.assertEqual(runners_for_source("e2e/journey/agent_guidance_steps.py", "local"),
                         {"devkit:agent-guidance"})

    def test_resolve_only_does_not_write_journey_reports(self):
        root = Path(__file__).resolve().parents[2]
        reports = root / ".journey" / "reports"
        before = {path.relative_to(root).as_posix(): (path.stat().st_size, path.stat().st_mtime_ns)
                  for path in reports.rglob("*") if path.is_file()} if reports.exists() else None
        with tempfile.TemporaryDirectory(prefix="journey-resolve-home-") as home:
            env = os.environ.copy()
            env.update({"KB_JOURNEY_ONLY": "agent:commit", "HOME": home})
            for key in ("KB_JOURNEY_CASES", "KB_PLATFORM_ROOT", "KB_HOME", "KB_NET_OFFSET"):
                env.pop(key, None)
            result = subprocess.run(["bash", "e2e/journey/run.sh", "--resolve-only"], cwd=root, env=env,
                                    capture_output=True, text=True, check=False, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('"front_door": "agent"', result.stdout)
        after = {path.relative_to(root).as_posix(): (path.stat().st_size, path.stat().st_mtime_ns)
                 for path in reports.rglob("*") if path.is_file()} if reports.exists() else None
        self.assertEqual(after, before)

    def test_real_resolve_only_keeps_s181_and_mcp_claim_owners(self):
        root = Path(__file__).resolve().parents[2]
        expected = {
            ("S-181.7", "local"): ("agent:commit", "platform.install"),
            ("S-181.7", "secured"): ("agent-secured:commit", "platform.install"),
            ("S-140.5", "local"): ("service-local:explore", "mcp"),
            ("S-140.5", "secured"): ("service-secured:explore", "mcp"),
        }
        for (case_id, mode), (selector, capability) in expected.items():
            with self.subTest(case=case_id, mode=mode):
                env = os.environ.copy()
                env.update({"KB_JOURNEY_CASES": case_id, "KB_JOURNEY_SELECTION_MODE": mode})
                for key in ("KB_JOURNEY_ONLY", "KB_JOURNEY_SELECTED_STEPS",
                            "KB_JOURNEY_SELECTED_OWNING_STEPS", "KB_JOURNEY_PREREQUISITE_STEPS"):
                    env.pop(key, None)
                result = subprocess.run(
                    ["bash", "e2e/journey/run.sh", "--resolve-only"], cwd=root, env=env,
                    capture_output=True, text=True, check=False, timeout=120,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                resolved = json.loads(result.stdout)
                self.assertEqual(resolved["selection"], [case_id])
                self.assertEqual(resolved["runners"], [selector])
                self.assertIn(capability, resolved["capabilities"])
                if case_id == "S-181.7":
                    self.assertIn("install and reapply generated secrets from the offline artifact cache",
                                  resolved["selectedOwningSteps"])
                else:
                    self.assertIn("project MCP cross-project isolation", resolved["selectedOwningSteps"])

    def test_runner_variant_registration_is_enforced_when_claim_executes(self):
        with patch.dict(os.environ, {
                "KB_JOURNEY_SELECTED_STEPS": "S-040.3",
                "KB_JOURNEY_RUNNER_SELECTOR": "agent:commit",
        }, clear=False):
            journey = Journey("local", "wrong-variant")
            result = journey.step("post-install running status", "platform.install", lambda: None,
                                  cases=["S-040.3"], runners=("human:default",))
        self.assertEqual(result.status, "FAIL")
        self.assertIn("registered for runner(s) human:default", result.message)

    def test_unselected_runner_variant_registration_is_not_emitted(self):
        with patch.dict(os.environ, {"KB_JOURNEY_RUNNER_SELECTOR": "agent:commit"}, clear=False):
            journey = Journey("local", "wrong-unselected-variant")
            result = journey.step("human-only install", "platform.install", lambda: None,
                                  cases=["S-040.1"], runners=("human:default",))
        self.assertEqual(result.status, "SKIPPED")

    def test_selected_claim_runs_only_on_its_completion_owner(self):
        base = {
            "KB_JOURNEY_CASES": "S-120.1",
            "KB_JOURNEY_SELECTED_STEPS": "S-120.1",
            "KB_JOURNEY_SELECTED_OWNING_STEPS": json.dumps({
                "Studio dashboard with selected project": ["S-120.1"],
            }),
        }
        with patch.dict(os.environ, {
                **base,
                "KB_JOURNEY_RUNNER_SELECTOR": "agent:commit",
                "KB_JOURNEY_SELECTED_COMPLETION_OWNERS": "{}",
        }, clear=False):
            other_runner = Journey("local", "s120-non-owner")
            calls = []
            result = other_runner.step(
                "Studio dashboard with selected project", "studio-project-dashboard",
                lambda: calls.append("ran"), cases=["S-120.1"],
                runners=("service-local:explore",),
            )
        self.assertEqual(result.status, "SKIPPED")
        self.assertEqual(calls, [])
        self.assertEqual(other_runner.missing_selected_claims([]), [])

        with patch.dict(os.environ, {
                **base,
                "KB_JOURNEY_RUNNER_SELECTOR": "service-local:explore",
                "KB_JOURNEY_SELECTED_COMPLETION_OWNERS": json.dumps({
                    "Studio dashboard with selected project": ["S-120.1"],
                }),
        }, clear=False):
            owner_runner = Journey("local", "s120-owner")
            result = owner_runner.step(
                "Studio dashboard with selected project", "studio-project-dashboard",
                lambda: None, cases=["S-120.1"], runners=("service-local:explore",),
            )
        self.assertEqual(result.status, "PASS")

    def test_every_registry_claim_is_reachable_by_step_selection(self):
        result = coverage("local", source="e2e/journey/service_runner.py")
        case = result["cases"][0]
        case["steps"] = [
            {"stepId": f"S-042.{number}", "claims": [{
                "kind": "journey", "source": "e2e/journey/service_runner.py",
                "line": next(iter(_case_declarations("e2e/journey/service_runner.py",
                                                       Path(__file__).resolve().parents[2])))}]}
            for number in (1, 2, 3)
        ]
        for step in case["steps"]:
            step_id = step["stepId"]
            self.assertEqual(selection_from_coverage([result], step_id)["steps"], [step_id])

    def test_unselected_claimed_step_is_reported_skipped_and_not_claimed(self):
        with patch.dict("os.environ", {"KB_JOURNEY_CASES": "S-042", "KB_JOURNEY_SELECTED_STEPS": "S-042.1"}):
            journey = Journey("local")
            skipped = journey.step("other step", "auth", lambda: self.fail("check must not run"),
                                   cases=["S-042.2"])
            self.assertEqual(skipped.status, "SKIPPED")
            self.assertEqual(skipped.message, "not selected")
            unclaimed = journey.step("unclaimed helper", "auth", lambda: self.fail("helper must not run"))
            self.assertEqual(unclaimed.status, "SKIPPED")
            self.assertEqual(journey.result().case_run["claims"], [])
            case_run = journey.result().case_run
            self.assertNotIn("partial", case_run)
            self.assertEqual(case_run["selection"], ["S-042"])

if __name__ == "__main__":
    unittest.main()
