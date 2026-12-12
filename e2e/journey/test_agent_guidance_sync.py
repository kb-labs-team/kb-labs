"""Run the registered S-334 journey steps against the real kb-devkit CLI."""

import os
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from select_from_cases import _case_declarations, selection_from_coverage


ROOT = Path(__file__).resolve().parents[2]
DEVKIT = Path(os.environ.get("KB_DEVKIT_BIN", ROOT / "tools/kb-devkit/kb-devkit")).resolve()
CASE_IDS = ("S-334.1", "S-334.2", "S-334.3")


class AgentGuidanceSyncJourneyTest(unittest.TestCase):
    def test_normal_case_resolver_routes_activated_claims_to_devkit_runner(self):
        source = "e2e/journey/agent_guidance_steps.py"
        declarations = _case_declarations(source, ROOT)
        steps = []
        for case_id in CASE_IDS:
            line = next(
                line for line, declaration in declarations.items()
                if case_id in declaration["cases"]
            )
            steps.append({
                "stepId": case_id,
                "claims": [{"kind": "journey", "source": source, "line": line}],
            })
        coverage = [{"mode": "local", "cases": [{
            "id": "S-334",
            # Planned cases are excluded in production. Model the post-activation catalog row
            # here to verify the ordinary resolver route without changing the product case.
            "status": "active",
            "steps": steps,
        }]}]

        selection = selection_from_coverage(
            coverage,
            ",".join(CASE_IDS),
            mode="local",
            requested_runners="devkit:agent-guidance",
        )

        self.assertEqual(selection["runners"], ["devkit:agent-guidance"])
        self.assertEqual(selection["steps"], list(CASE_IDS))

    def test_production_runner_runs_selected_journey_against_real_cli(self):
        with tempfile.TemporaryDirectory(prefix="kb-agent-guidance-runner-report-") as temporary:
            report = Path(temporary) / "journey-summary.md"
            source = "e2e/journey/agent_guidance_steps.py"
            declarations = _case_declarations(source, ROOT)
            owners = {}
            owner_sources = {}
            for declaration in declarations.values():
                for case_id in declaration["cases"]:
                    owner_claims = owners.setdefault(declaration["name"], [])
                    if case_id not in owner_claims:
                        owner_claims.append(case_id)
                        owner_sources.setdefault(declaration["name"], {})[case_id] = [
                            f"{source}:{declaration['line']}"
                        ]
            env = os.environ.copy()
            env.update({
                "KB_CREATE_DOWNLOAD_BASE_URL": "http://journey-fixture.invalid",
                "KB_JOURNEY_CASES": ",".join(CASE_IDS),
                "KB_JOURNEY_SELECTED_STEPS": ",".join(CASE_IDS),
                "KB_JOURNEY_SELECTED_OWNING_STEPS": json.dumps({
                    "preview and synchronize shared agent guidance": ["S-334.1"],
                    "detect stale guidance without writing during check": ["S-334.2"],
                    "remove only owned stale wrappers and reject collisions": ["S-334.3"],
                }),
                "KB_JOURNEY_SELECTED_COMPLETION_OWNERS": json.dumps(owners),
                "KB_JOURNEY_SELECTED_OWNING_SOURCES": json.dumps(owner_sources),
                "KB_JOURNEY_PREREQUISITE_STEPS": "[]",
                "KB_JOURNEY_PREREQUISITE_FLOWS": "[]",
                "KB_JOURNEY_SELECTED_CAPABILITIES": "devkit-agent-guidance",
                "KB_JOURNEY_RUNNER_SELECTOR": "devkit:agent-guidance",
                "KB_JOURNEY_ONLY": "devkit:agent-guidance",
                "KB_JOURNEY_SCENARIO": "explore",
                "KB_JOURNEY_FRONT_DOOR": "agent",
                "KB_JOURNEY_VARIANT": "default",
                "KB_JOURNEY_SUMMARY": str(report),
                "KB_JOURNEY_WORKSPACE_ROOT": str(ROOT),
                "KB_JOURNEY_DEVKIT_BIN": str(DEVKIT),
            })
            result = subprocess.run(
                [sys.executable, str(ROOT / "e2e/journey/runner.py")],
                cwd=ROOT,
                env=env,
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stdout)
            reports = list(Path(temporary).glob("installer-case-*.json"))
            self.assertEqual(len(reports), 1, result.stdout)
            payload = json.loads(reports[0].read_text(encoding="utf-8"))
            self.assertEqual(payload["status"], "PASS", payload.get("first_failure"))
            self.assertEqual(
                {claim["claimId"] for claim in payload["case_run"]["claims"]},
                set(CASE_IDS),
            )


if __name__ == "__main__":
    unittest.main()
