from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from service_steps import FlowGraph, Journey, StepResult
from workspace_steps import (record_workspace_checkout_preflight, run_workspace_cli_steps,
                             workspace_checkout_problem)
from installed_fixture import configure_hermetic_cli_fixture
from journey_selection import JourneySelection
from select_from_cases import _case_declarations


class WorkspaceCliStepsTest(unittest.TestCase):
    @staticmethod
    def service_selection(claims=()):
        return JourneySelection(
            requested=tuple(claims), claims=frozenset(claims), owning_steps={},
            prerequisite_steps=frozenset(), prerequisite_flows=frozenset(),
            capabilities=frozenset(), runner_selector="service-local:explore",
            requested_runners="",
        )

    @staticmethod
    def prepared_journey(run_id, claims, repo_root):
        journey = Journey("local", run_id, selection=WorkspaceCliStepsTest.service_selection(claims))
        graph = FlowGraph(journey, {"workspace": ()})
        problem = record_workspace_checkout_preflight(journey, repo_root)
        return journey, graph, problem

    def test_has_selected_claims_uses_resolved_owner_selection(self):
        selected = Journey("local", "workspace-claims-selected",
                           selection=self.service_selection(("S-179.3",)))
        unselected = Journey("local", "workspace-claims-unselected",
                             selection=self.service_selection(()))

        self.assertTrue(selected.has_selected_claims())
        self.assertFalse(unselected.has_selected_claims())

    # case: S-179.2
    # case: S-203.1
    def test_workspace_cli_claims_route_to_the_service_runners(self):
        source = "e2e/journey/workspace_steps.py"
        root = Path(__file__).resolve().parents[2]
        expected_runners = ["service-local:explore", "service-secured:explore"]
        declarations = _case_declarations(source, root)
        selected = {
            declaration["name"]: declaration["runners"]
            for declaration in declarations.values()
            if declaration["name"] == "validate QA cases with the workspace CLI"
        }
        self.assertEqual(selected, {
            "validate QA cases with the workspace CLI": expected_runners,
        })

    def test_hermetic_fixture_preserves_plugins_link_when_workspace_is_platform_root(self):
        with tempfile.TemporaryDirectory(prefix="kb-workspace-cli-self-root-") as directory:
            root = Path(directory) / "workspace"
            root.mkdir()
            source_plugins = Path(directory) / "source-plugins"
            source_plugins.mkdir()
            (source_plugins / "commit").mkdir()
            (root / "plugins").symlink_to(source_plugins, target_is_directory=True)
            (root / "e2e").mkdir()

            with patch("installed_fixture.write_local_access_mode", side_effect=lambda platform_root, source_config: platform_root):
                configure_hermetic_cli_fixture(root, workspace_root=root, platform_root=root)

            self.assertEqual((root / "plugins").resolve(strict=True), source_plugins.resolve())
            self.assertTrue((root / "plugins" / "commit").is_dir())

    def test_hermetic_fixture_uses_explicit_source_workspace_dependencies(self):
        with tempfile.TemporaryDirectory(prefix="kb-workspace-cli-source-root-") as directory:
            temp_root = Path(directory)
            source_root = temp_root / "source"
            platform_root = temp_root / "staged-workspace"
            source_modules = source_root / "node_modules" / ".pnpm" / "node_modules"
            source_modules.mkdir(parents=True)
            platform_root.mkdir()
            (platform_root / ".kb").mkdir()
            (platform_root / ".kb" / "kb.config.jsonc").write_text("{}\n", encoding="utf-8")

            configure_hermetic_cli_fixture(
                temp_root / "home",
                env={},
                workspace_root=platform_root,
                platform_root=platform_root,
                source_config=platform_root / ".kb" / "kb.config.jsonc",
                source_workspace_root=source_root,
            )

            modules_link = platform_root / "node_modules"
            self.assertTrue(modules_link.is_symlink())
            self.assertEqual(modules_link.resolve(strict=True), source_modules.resolve())
            self.assertFalse(modules_link.resolve(strict=True).is_relative_to(platform_root.resolve()))

    def test_hermetic_fixture_does_not_link_platform_node_modules_into_itself(self):
        with tempfile.TemporaryDirectory(prefix="kb-workspace-cli-self-modules-") as directory:
            root = Path(directory) / "workspace"
            (root / ".kb").mkdir(parents=True)
            (root / ".kb" / "kb.config.jsonc").write_text("{}\n", encoding="utf-8")
            (root / "node_modules" / ".pnpm" / "node_modules").mkdir(parents=True)

            configure_hermetic_cli_fixture(
                Path(directory) / "home",
                env={},
                workspace_root=root,
                platform_root=root,
                source_config=root / ".kb" / "kb.config.jsonc",
                source_workspace_root=root,
            )

            self.assertFalse((root / "node_modules").is_symlink())
            self.assertTrue((root / "node_modules" / ".pnpm" / "node_modules").is_dir())

    def test_missing_workspace_checkout_fails_once_with_all_workspace_claims(self):
        with tempfile.TemporaryDirectory(prefix="kb-workspace-missing-") as directory:
            journey = Journey("local", "workspace-cli-missing",
                              selection=self.service_selection(("S-179.3",)))
            graph = FlowGraph(journey, {"workspace": ()})
            run_workspace_cli_steps(journey, Path(directory))

        result = journey.result()
        probe = next(step for step in result.steps if step["name"] == "state probe: workspace-checkout")
        blocked = next(step for step in result.steps if step["name"] == "list workspace plugin command groups")
        self.assertIn("KB_JOURNEY_WORKSPACE_ROOT", probe["message"])
        self.assertEqual(probe["status"], "FAIL")
        self.assertEqual(probe["cases"], [])
        self.assertEqual(blocked["status"], "BLOCKED")
        self.assertEqual(blocked["cases"], ["S-179.3"])
        self.assertIn("state:workspace-checkout", blocked["details"]["requires"])
        self.assertEqual(result.case_run["claims"], [])
        self.assertFalse(graph.states["workspace-checkout"]["passed"])

    def test_missing_workspace_checkout_blocks_project_identity_claim(self):
        with tempfile.TemporaryDirectory(prefix="kb-workspace-missing-project-") as directory:
            journey = Journey("local", "workspace-cli-missing-project",
                              selection=self.service_selection(("S-204.7",)))
            run_workspace_cli_steps(journey, Path(directory))

        result = journey.result()
        blocked = next(step for step in result.steps
                       if step["name"] == "reject project identity outside the registry")
        self.assertEqual(blocked["status"], "BLOCKED")
        self.assertEqual(blocked["cases"], ["S-204.7"])

    def test_missing_workspace_checkout_omits_unselected_project_identity_claim(self):
        with tempfile.TemporaryDirectory(prefix="kb-workspace-missing-unselected-project-") as directory:
            journey = Journey("local", "workspace-cli-missing-unselected-project",
                              selection=self.service_selection(("S-179.3",)))
            run_workspace_cli_steps(journey, Path(directory))

        self.assertNotIn("reject project identity outside the registry",
                         [step["name"] for step in journey.result().steps])

    def test_successful_preflight_does_not_claim_a_blocked_product_step(self):
        repo_root = Path(__file__).resolve().parents[2]
        journey = Journey("local", "workspace-cli-unselected",
                          selection=self.service_selection(("S-179.3",)))
        graph = FlowGraph(journey, {"workspace": ()})
        self.assertIsNone(record_workspace_checkout_preflight(journey, repo_root))
        self.assertTrue(graph.states["workspace-checkout"]["passed"])
        self.assertEqual(graph.states["workspace-checkout"]["claim"], "no case claim")
        graph.invalidate_state("workspace-checkout", group="workspace", step="workspace changed",
                               evidence="simulated checkout state change")
        run_workspace_cli_steps(journey, repo_root, prechecked=True)

        result = journey.result()
        product_step = next(step for step in result.steps
                            if step["name"] == "list workspace plugin command groups")
        self.assertEqual(product_step["status"], "BLOCKED")
        self.assertIn("state:workspace-checkout", product_step["details"]["requires"])
        self.assertEqual(result.case_run["claims"], [])

    def test_v2_claim_export_suppresses_blocked_status_in_any_order(self):
        scenarios = (
            (["PASS", "BLOCKED"], []),
            (["BLOCKED", "PASS"], []),
            (["FAIL", "BLOCKED"], ["FAIL"]),
            (["BLOCKED", "FAIL"], ["FAIL"]),
            (["BLOCKED"], []),
        )
        for statuses, expected in scenarios:
            with self.subTest(statuses=statuses):
                journey = Journey("local", "claim-export")
                journey.steps.extend(
                    StepResult("product assertion", "workspace-cli", "local", status, 0.0,
                               status.lower(), ["S-179.3"], step_id="case:S-179.3")
                    for status in statuses
                )

                result = journey.result()

                self.assertEqual([claim["status"] for claim in result.case_run["claims"]], expected)
                self.assertEqual([step["status"] for step in result.steps], statuses)

    def test_workspace_cli_loads_plugins_and_validates_cases(self):
        repo_root = Path(__file__).resolve().parents[2]
        journey, _graph, problem = self.prepared_journey(
            "workspace-cli", ("S-179.2", "S-203.1"), repo_root)
        self.assertIsNone(problem)
        run_workspace_cli_steps(journey, repo_root, prechecked=True)

        result = journey.result()
        claims = {claim["claimId"] for claim in result.case_run["claims"]}
        self.assertEqual(result.status, "PASS", result.first_failure)
        self.assertEqual(claims, {"S-179.2", "S-203.1"})
        self.assertIn("S-179.2", journey.selection_boundary.claims)
        names = [step["name"] for step in result.steps]
        self.assertEqual(names.count("validate QA cases with the workspace CLI"), 1)
        self.assertNotIn("workspace checkout is staged and built", names)

    def test_workspace_cli_reports_project_scope_config_recovery_command(self):
        repo_root = Path(__file__).resolve().parents[2]
        journey, _graph, problem = self.prepared_journey(
            "workspace-cli-project-config-scope", (), repo_root)
        self.assertIsNone(problem)
        run_workspace_cli_steps(journey, repo_root, prechecked=True)

        result = journey.result()
        self.assertEqual(result.status, "PASS", result.first_failure)
        self.assertIn("S-203.27", {claim["claimId"] for claim in result.case_run["claims"]})


if __name__ == "__main__":
    unittest.main()
