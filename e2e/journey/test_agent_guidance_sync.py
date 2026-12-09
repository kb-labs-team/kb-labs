"""Run the registered S-334 journey steps against the real kb-devkit CLI."""

import os
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from agent_guidance_steps import run_agent_guidance_steps
from journey_selection import JourneySelection
from service_steps import Journey


ROOT = Path(__file__).resolve().parents[2]
DEVKIT = Path(os.environ.get("KB_DEVKIT_BIN", ROOT / "tools/kb-devkit/kb-devkit"))
CASE_IDS = ("S-334.1", "S-334.2", "S-334.3")


class AgentGuidanceSyncJourneyTest(unittest.TestCase):
    def test_registered_journey_against_real_cli_in_disposable_workspace(self):
        selection = JourneySelection(
            requested=CASE_IDS,
            claims=frozenset(CASE_IDS),
            owning_steps={},
            prerequisite_steps=frozenset(),
            prerequisite_flows=frozenset(),
            capabilities=frozenset(),
            runner_selector="agent-guidance-sync",
            requested_runners="agent-guidance-sync",
        )
        journey = Journey("local", "agent-guidance-sync", selection=selection)

        run_agent_guidance_steps(journey, DEVKIT)

        result = journey.result()
        self.assertEqual(result.status, "PASS", result.first_failure)
        self.assertEqual(
            {claim["claimId"] for claim in result.case_run["claims"]},
            set(CASE_IDS),
        )
        self.assertEqual([step.status for step in result.steps], ["PASS", "PASS", "PASS"])


if __name__ == "__main__":
    unittest.main()
