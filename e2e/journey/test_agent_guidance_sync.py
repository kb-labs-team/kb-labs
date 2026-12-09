"""Product journey checks for the real kb-devkit agent-guidance sync command."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
DEVKIT = Path(os.environ.get("KB_DEVKIT_BIN", ROOT / "tools/kb-devkit/kb-devkit"))


class AgentGuidanceSyncJourney(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="kb-agent-guidance-journey-")
        self.root = Path(self.temp.name)
        self.write("devkit.yaml", """schemaVersion: 2
workspace:
  discovery: ["packages/*"]
sync:
  sources:
    agent-guidance:
      type: agent-guidance
      path: .agents/skill-sync.json
  targets:
    - source: agent-guidance
      to: .
""")
        self.write("AGENTS.md", "# Workspace guidance\n\nShared contributor rules.\n")
        self.write("packages/web/AGENTS.md", "# Web guidance\n\nWeb package rules.\n")
        self.write(".agents/skill-sync.json", """{
  "claude": {"docs-authoring": {"paths": ["docs/**"]}},
  "claudeInstructionDirs": ["packages/web"]
}
""")
        self.write(".agents/skills/docs-authoring/SKILL.md", """---
name: docs-authoring
description: Write accurate product documentation.
---

Use the repository docs workflow.
""")

    def tearDown(self):
        self.temp.cleanup()

    def write(self, relative, content):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        return path

    def run_sync(self, *args, success=True):
        result = subprocess.run(
            [str(DEVKIT), "sync", "--source", "agent-guidance", *args],
            cwd=self.root,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            check=False,
        )
        if success and result.returncode != 0:
            self.fail(f"kb-devkit exited {result.returncode}:\n{result.stdout}")
        if not success and result.returncode == 0:
            self.fail(f"expected kb-devkit to report drift:\n{result.stdout}")
        return result.stdout

    # case: S-334.1
    def test_preview_apply_and_repeat_are_idempotent(self):
        outputs = ["CLAUDE.md", "packages/web/CLAUDE.md", ".claude/skills/docs-authoring/SKILL.md"]
        preview = self.run_sync("--dry-run", "--verbose")
        for relative in outputs:
            self.assertIn(relative, preview)
            self.assertFalse((self.root / relative).exists(), f"preview wrote {relative}")

        self.run_sync()
        first = {relative: (self.root / relative).read_bytes() for relative in outputs}
        self.assertIn("@AGENTS.md", first["CLAUDE.md"].decode())
        self.assertIn("@AGENTS.md", first["packages/web/CLAUDE.md"].decode())
        self.assertIn(".agents/skills/docs-authoring/SKILL.md", first[outputs[2]].decode())
        self.run_sync()
        self.assertEqual(first, {relative: (self.root / relative).read_bytes() for relative in outputs})
        self.run_sync("--check", "--verbose")

    # case: S-334.2
    def test_check_reports_drift_without_mutating_workspace(self):
        self.run_sync()
        wrapper = self.root / ".claude/skills/docs-authoring/SKILL.md"
        original = wrapper.read_bytes()
        self.write(".agents/skills/docs-authoring/SKILL.md", """---
name: docs-authoring
description: Write clear, correct product docs.
---

Use the repository docs workflow.
""")
        output = self.run_sync("--check", "--verbose", success=False)
        self.assertIn(".claude/skills/docs-authoring/SKILL.md", output)
        self.assertEqual(original, wrapper.read_bytes(), "check must not repair or mutate outputs")
        self.run_sync()
        self.run_sync("--check", "--verbose")

    # case: S-334.3
    def test_cleanup_removes_owned_wrapper_and_preserves_handwritten_skill(self):
        self.run_sync()
        retired = self.root / ".claude/skills/docs-authoring/SKILL.md"
        handwritten = self.write(".claude/skills/personal/SKILL.md", "My personal, handwritten skill.\n")
        self.write(".agents/skill-sync.json", """{
  "claude": {},
  "claudeInstructionDirs": ["packages/web"]
}
""")
        preview = self.run_sync("--dry-run", "--verbose")
        self.assertIn("docs-authoring", preview)
        self.assertTrue(retired.exists(), "cleanup preview removed the retired wrapper")
        self.run_sync()
        self.assertFalse(retired.exists(), "sync retained its stale generated wrapper")
        self.assertEqual("My personal, handwritten skill.\n", handwritten.read_text())
        self.run_sync("--check", "--verbose")


if __name__ == "__main__":
    unittest.main()
