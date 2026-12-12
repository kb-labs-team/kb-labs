import json
import re
import tempfile
import unittest
from pathlib import Path

from adapter_author_steps import (PACKAGE, SUBJECT, _adapter_source, _find_plan,
                                  _adapter_workspace_dir, _manifest_declares_llm,
                                  _resolved_generated_llm)
from dispatch_registry import runners_for_source
from installed_fixture import active_platform_root
from select_from_cases import _case_declarations, resolve_selection
from service_runner import service_selection_groups


class AdapterAuthorJourneyTests(unittest.TestCase):
    def test_s346_preview_accepts_only_the_top_level_commit_run_plan(self):
        plan = {"metadata": {"llmUsed": True}, "commits": []}

        self.assertIs(_find_plan({"plan": plan, "applied": False}), plan)
        self.assertIsNone(_find_plan({"diagnostics": {"plan": plan}, "applied": False}))
        self.assertIsNone(_find_plan({"diagnostics": [{"plan": plan}], "applied": False}))

    def test_scaffold_manifest_check_requires_the_actual_illm_property(self):
        self.assertTrue(_manifest_declares_llm("export const manifest = {\n  implements: 'ILLM',\n};\n"))
        self.assertFalse(_manifest_declares_llm("// implements: 'ILLM'\nexport const manifest = {};\n"))
        self.assertFalse(_manifest_declares_llm("export const manifest = { implements: 'IStorage' };\n"))

    def test_resolved_adapter_check_requires_real_generated_llm_binding(self):
        self.assertTrue(_resolved_generated_llm({"adapters": [
            {"slot": "llm", "implementation": PACKAGE, "mode": "real"},
            {"slot": "storage", "implementation": "@kb-labs/adapters-fs", "mode": "real"},
        ]}))
        for payload in (
            {},
            {"adapters": None},
            {"adapters": [{"slot": "llm", "implementation": PACKAGE, "mode": "fallback"}]},
            {"adapters": [{"slot": "llm", "implementation": "@other/adapter", "mode": "real"}]},
        ):
            with self.subTest(payload=payload):
                self.assertFalse(_resolved_generated_llm(payload))

    # case: S-346.3
    def test_generated_illm_response_has_the_deterministic_commit_plan_and_usage(self):
        source = _adapter_source()
        match = re.search(r"content: (\"(?:\\.|[^\"])*\"),", source)
        self.assertIsNotNone(match)
        response = json.loads(json.loads(match.group(1)))
        self.assertEqual(len(response["commits"]), 1)
        commit = response["commits"][0]
        self.assertEqual(
            f"{commit['type']}({commit['scope']}): {commit['message']}",
            SUBJECT,
        )
        self.assertEqual(commit["files"], ["journey-s346/change.ts"])
        self.assertEqual(commit["reasoning"]["confidence"], 0.95)
        self.assertIn("usage: { promptTokens: 1, completionTokens: 1 }", source)
        self.assertIn("model: 'journey-adapter-fixture'", source)

    # case: S-346.1
    def test_all_s346_steps_route_to_installed_adapter_author_group(self):
        expected = {f"S-346.{step}" for step in range(1, 7)}
        service = service_selection_groups(runner_selector="service-local:explore")["adapter-author"]
        self.assertEqual(expected, set(service["cases"]))
        self.assertIn("marketplace-available", service["depends_on"])
        self.assertNotIn("fixtures-installed", service["depends_on"])

        source = "e2e/journey/adapter_author_steps.py"
        claims = {}
        for declaration in _case_declarations(source, Path(__file__).resolve().parents[2]).values():
            for case_id in declaration.get("cases", []):
                if case_id in expected:
                    claims.setdefault(case_id, declaration)
        self.assertEqual(set(claims), expected)
        owners_by_step = {}
        for case_id, declaration in claims.items():
            selectors = declaration["runners"] or sorted(runners_for_source(source, "local"))
            owners_by_step[case_id] = {selector: {case_id} for selector in selectors}
        resolved = resolve_selection(
            sorted(expected),
            {case_id: {source} for case_id in expected},
            {case_id: [declaration] for case_id, declaration in claims.items()},
            {},
            owners_by_step,
        )
        self.assertEqual(resolved["runners"], ["service-local:explore"])
        service_claims = resolved["selectedOwningStepsByRunner"]["service-local:explore"]
        self.assertEqual({claim for claims in service_claims.values() for claim in claims}, expected)

    # case: S-346.1
    def test_scaffold_output_path_is_relative_to_platform_root_not_active_version(self):
        with tempfile.TemporaryDirectory(prefix="s346-platform-root-") as temporary:
            root = Path(temporary)
            version = root / "versions" / "v1"
            version.mkdir(parents=True)
            (root / "current").symlink_to(Path("versions") / "v1")
            output = _adapter_workspace_dir(root)
            self.assertEqual(output, root.resolve() / "adapters" / "demo-adapter")
            self.assertNotEqual(output, active_platform_root(root) / "adapters" / "demo-adapter")


if __name__ == "__main__":
    unittest.main()
