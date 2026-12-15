"""Guard the opt-in boundary and permissions of the hosted replay."""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[4]


class WorkflowRoutingTests(unittest.TestCase):
    def test_replay_is_opt_in_and_only_replay_receives_actions_read(self):
        workflow = (ROOT / ".github/workflows/installer-journey.yml").read_text()
        header, jobs = workflow.split("\njobs:\n", 1)
        self.assertRegex(header, r"pnpm_replay:\n(?:        .*\n)*?        type: boolean\n(?:        .*\n)*?        default: false")
        self.assertNotIn("actions:", header)
        journey, replay = jobs.split("  pnpm-replay:\n", 1)
        self.assertRegex(journey, r"if: \$\{\{ !inputs\.pnpm_replay \}\}")
        self.assertNotIn("actions:", journey)
        self.assertIn("./.github/workflows/reusable-installer-journey.yml", journey)
        self.assertRegex(replay, r"if: \$\{\{ inputs\.pnpm_replay \}\}")
        self.assertIn("./.github/workflows/test-pnpm-candidate-replay.yml", replay)
        self.assertRegex(replay, r"permissions:\n      contents: read\n      actions: read\n")

    def test_replay_is_callable_and_has_no_write_permissions(self):
        workflow = (ROOT / ".github/workflows/test-pnpm-candidate-replay.yml").read_text()
        self.assertIn("  workflow_call:\n", workflow)
        self.assertNotIn("workflow_dispatch:", workflow)
        self.assertNotRegex(workflow, r":\s*write\b")


if __name__ == "__main__":
    unittest.main()
