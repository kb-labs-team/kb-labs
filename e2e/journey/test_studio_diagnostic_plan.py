import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import studio_diagnostic_plan as diagnostic_plan


def coverage_for(*claims_by_step):
    steps = []
    for step_id, sources in claims_by_step:
        steps.append({"stepId": step_id, "claims": [
            {"kind": "e2e", "source": source} for source in sources
        ]})
    return [{"mode": "local", "cases": [{
        "id": "S-AREA", "area": "studio", "status": "active", "steps": steps,
    }]}]


def no_owner(step_id):
    return ValueError(
        f"selected claims have no executable registration for the requested mode: {step_id}. "
        f"Available registrations: {step_id} has no eligible runner variant; "
        "register the claim on its executable step"
    )


class StudioDiagnosticPlanTests(unittest.TestCase):
    def test_keeps_executable_browser_claim_with_runner_owner(self):
        source = "e2e/studio/scenarios/default/cases/fresh-host.spec.ts"
        results = [{"mode": "local", "cases": [{
            "id": "S-055", "area": "studio", "status": "active", "steps": [{
                "stepId": "S-055.1", "claims": [{
                    "kind": "e2e", "source": source, "line": 399,
                }],
            }],
        }]}]
        with patch.object(diagnostic_plan, "claim_step_ids_for_area", return_value=["S-055.1"]):
            plan = diagnostic_plan.create_plan(results, area="studio", mode="local")

        self.assertEqual(plan["steps"], ["S-055.1"])
        self.assertIn("service-local:explore", plan["runners"])
        self.assertEqual(plan["owners"]["service-local:explore"], ["S-055.1"])
        self.assertEqual(plan["selectedClaimOwners"], {})

    def test_omits_only_external_e2e_step_with_explicit_no_owner_result(self):
        results = coverage_for(
            ("S-022.5", ["e2e/gateway/scenarios/default/cases/project-routing-errors.spec.ts"]),
            ("S-120.1", ["e2e/journey/runner.py"]),
        )

        def resolve(_results, requested, *, mode, requested_runners):
            self.assertEqual(mode, "local")
            if requested == "S-022.5":
                raise no_owner(requested)
            selected = requested.split(",")
            return {"selection": selected, "runners": ["studio"], "steps": selected,
                    "owners": {"studio": selected},
                    "selectedClaimOwners": {"Studio": selected}}

        with patch.object(diagnostic_plan, "claim_step_ids_for_area", return_value=["S-022.5", "S-120.1"]), \
                patch.object(diagnostic_plan, "selection_from_coverage", side_effect=resolve):
            plan = diagnostic_plan.create_plan(results, area="studio", mode="local")

        self.assertEqual(plan["requestedClaims"], ["S-022.5", "S-120.1"])
        self.assertEqual(plan["selectedClaims"], ["S-120.1"])
        self.assertEqual(plan["excludedClaims"], [{
            "stepId": "S-022.5",
            "sources": ["e2e/gateway/scenarios/default/cases/project-routing-errors.spec.ts"],
            "reason": diagnostic_plan.OMISSION_REASON,
        }])

    def test_fails_closed_for_mixed_external_and_journey_sources(self):
        results = coverage_for(("S-022.5", [
            "e2e/gateway/scenarios/default/cases/project-routing-errors.spec.ts",
            "e2e/journey/runner.py",
        ]))
        with patch.object(diagnostic_plan, "claim_step_ids_for_area", return_value=["S-022.5"]), \
                patch.object(diagnostic_plan, "selection_from_coverage", side_effect=ValueError(
                    str(no_owner("S-022.5")))):
            with self.assertRaisesRegex(ValueError, "mixed or internal Journey source"):
                diagnostic_plan.create_plan(results, area="studio", mode="local")

    def test_fails_closed_for_ownerless_internal_journey_source(self):
        results = coverage_for(("S-120.1", ["e2e/journey/runner.py"]))
        with patch.object(diagnostic_plan, "claim_step_ids_for_area", return_value=["S-120.1"]), \
                patch.object(diagnostic_plan, "selection_from_coverage", side_effect=ValueError(
                    str(no_owner("S-120.1")))):
            with self.assertRaisesRegex(ValueError, "mixed or internal Journey source"):
                diagnostic_plan.create_plan(results, area="studio", mode="local")

    def test_preserves_external_e2e_claim_when_it_has_a_journey_owner(self):
        results = coverage_for(("S-022.5", ["e2e/gateway/scenarios/default/cases/project-routing-errors.spec.ts"]))
        with patch.object(diagnostic_plan, "claim_step_ids_for_area", return_value=["S-022.5"]), \
                patch.object(diagnostic_plan, "selection_from_coverage", return_value={
                    "selection": ["S-022.5"], "runners": ["gateway"], "steps": ["S-022.5"],
                    "owners": {"gateway": ["S-022.5"]},
                    "selectedClaimOwners": {"Gateway": ["S-022.5"]},
                }):
            plan = diagnostic_plan.create_plan(results, area="studio", mode="local")
        self.assertEqual(plan["selectedClaims"], ["S-022.5"])
        self.assertEqual(plan["excludedClaims"], [])

    def test_fails_closed_on_non_owner_selection_errors(self):
        results = coverage_for(("S-022.5", ["e2e/gateway/scenarios/default/cases/project-routing-errors.spec.ts"]))
        with patch.object(diagnostic_plan, "claim_step_ids_for_area", return_value=["S-022.5"]), \
                patch.object(diagnostic_plan, "selection_from_coverage", side_effect=ValueError("dependency error")):
            with self.assertRaisesRegex(ValueError, "dependency error"):
                diagnostic_plan.create_plan(results, area="studio", mode="local")

    def test_rejects_noncanonical_external_source_alias(self):
        results = coverage_for(("S-022.5", [
            "e2e/./gateway/scenarios/default/cases/project-routing-errors.spec.ts",
        ]))
        with patch.object(diagnostic_plan, "claim_step_ids_for_area", return_value=["S-022.5"]), \
                patch.object(diagnostic_plan, "selection_from_coverage", side_effect=ValueError(
                    str(no_owner("S-022.5")))):
            with self.assertRaisesRegex(ValueError, "not repository-relative E2E"):
                diagnostic_plan.create_plan(results, area="studio", mode="local")


if __name__ == "__main__":
    unittest.main()
