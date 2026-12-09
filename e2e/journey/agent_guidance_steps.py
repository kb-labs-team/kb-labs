"""Disposable workspace journey for the kb-devkit agent-guidance sync source."""
from __future__ import annotations

import json
import subprocess
import tempfile
from pathlib import Path

from service_steps import Journey


def run_agent_guidance_steps(journey: Journey, cli: str | Path) -> None:
    with tempfile.TemporaryDirectory(prefix="kb-agent-guidance-journey-") as temporary:
        root = Path(temporary)

        def write(relative: str, content: str) -> Path:
            path = root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
            return path

        write("devkit.yaml", """schemaVersion: 2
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
        write("AGENTS.md", "# Workspace guidance\n\nShared contributor rules.\n")
        write("packages/web/AGENTS.md", "# Web guidance\n\nWeb package rules.\n")
        manifest_path = write(".agents/skill-sync.json", json.dumps({
            "claude": {"docs-authoring": {"paths": ["docs/**"]}},
            "claudeInstructionDirs": ["packages/web"],
        }, indent=2) + "\n")
        skill_path = write(".agents/skills/docs-authoring/SKILL.md", """---
name: docs-authoring
description: Write accurate product documentation.
---

Use the repository docs workflow.
""")
        outputs = (
            "CLAUDE.md",
            "packages/web/CLAUDE.md",
            ".claude/skills/docs-authoring/SKILL.md",
        )

        def run(*args: str, success: bool = True) -> str:
            result = subprocess.run(
                [str(cli), "sync", "--source", "agent-guidance", *args],
                cwd=root,
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                check=False,
            )
            if success != (result.returncode == 0):
                expected = "succeed" if success else "fail"
                raise RuntimeError(
                    f"kb-devkit was expected to {expected} (exit {result.returncode}):\n{result.stdout}"
                )
            return result.stdout

        def preview_and_repeat() -> str | None:
            preview = run("--dry-run", "--verbose")
            for relative in outputs:
                if relative not in preview and str(root / relative) not in preview:
                    return f"dry-run did not list generated output {relative}: {preview}"
                if (root / relative).exists():
                    return f"dry-run wrote generated output {relative}"
            run()
            first = {relative: (root / relative).read_bytes() for relative in outputs}
            if b"@AGENTS.md" not in first["CLAUDE.md"]:
                return "root Claude entry point does not import AGENTS.md"
            if b"@AGENTS.md" not in first["packages/web/CLAUDE.md"]:
                return "scoped Claude entry point does not import AGENTS.md"
            if b".agents/skills/docs-authoring/SKILL.md" not in first[outputs[2]]:
                return "generated skill wrapper does not refer to the canonical skill"
            run()
            if first != {relative: (root / relative).read_bytes() for relative in outputs}:
                return "repeating sync changed current generated outputs"
            run("--check", "--verbose")
            return None

        journey.step(
            "preview and synchronize shared agent guidance",
            "devkit-agent-guidance",
            preview_and_repeat,
            cases=["S-334.1"],
        )

        def detect_drift() -> str | None:
            wrapper = root / outputs[2]
            original = wrapper.read_bytes()
            skill_path.write_text("""---
name: docs-authoring
description: Write clear, correct product docs.
---

Use the repository docs workflow.
""", encoding="utf-8")
            output = run("--check", "--verbose", success=False)
            if outputs[2] not in output and str(wrapper) not in output:
                return f"drift check did not identify stale output {outputs[2]}: {output}"
            if wrapper.read_bytes() != original:
                return "drift check mutated a generated output"
            run()
            run("--check", "--verbose")
            return None

        journey.step(
            "detect stale guidance without writing during check",
            "devkit-agent-guidance",
            detect_drift,
            cases=["S-334.2"],
        )

        def cleanup_owned_output() -> str | None:
            retired = root / outputs[2]
            handwritten = write(".claude/skills/personal/SKILL.md", "My personal, handwritten skill.\n")
            manifest_path.write_text(json.dumps({
                "claude": {},
                "claudeInstructionDirs": ["packages/web"],
            }, indent=2) + "\n", encoding="utf-8")
            preview = run("--dry-run", "--verbose")
            if "docs-authoring" not in preview and str(retired) not in preview:
                return f"cleanup preview did not list the retired generated wrapper: {preview}"
            if not retired.exists():
                return "cleanup preview removed the retired wrapper"
            run()
            if retired.exists():
                return "sync retained its stale generated wrapper"
            if handwritten.read_text(encoding="utf-8") != "My personal, handwritten skill.\n":
                return "sync changed the handwritten skill"
            run("--check", "--verbose")

            manifest_path.write_text(json.dumps({
                "claude": {"personal": {"paths": []}},
                "claudeInstructionDirs": ["packages/web"],
            }, indent=2) + "\n", encoding="utf-8")
            write(".agents/skills/personal/SKILL.md", """---
name: personal
description: A test skill.
---

Canonical instructions.
""")
            collision = root / ".claude/skills/personal/SKILL.md"
            snapshot = {relative: (root / relative).read_bytes() for relative in outputs[:2]}
            failure = run(success=False)
            if "unowned" not in failure:
                return f"sync did not reject unowned destination {collision}: {failure}"
            if collision.read_text(encoding="utf-8") != "My personal, handwritten skill.\n":
                return "sync overwrote the unowned destination"
            if snapshot != {relative: (root / relative).read_bytes() for relative in outputs[:2]}:
                return "sync wrote other outputs before rejecting the unowned destination"
            return None

        journey.step(
            "remove only owned stale wrappers and reject collisions",
            "devkit-agent-guidance",
            cleanup_owned_output,
            cases=["S-334.3"],
        )
