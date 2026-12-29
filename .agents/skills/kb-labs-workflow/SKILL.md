---
name: kb-labs-workflow
description: Inspect KB Labs workflows, explain step failures, skipped checks and job results. For GitHub Actions use kb-labs-ci.
---

# Inspect a KB Labs workflow

Use the smallest source that answers the question. For a known ID use `workflow__workflow_defs_view` with JSON output if listed among enabled tools. If absent, go directly to the local definition. List definitions only for unknown IDs. Check for truncation.

- **Commands or skipped checks:** For a standalone workflow read `.kb/workflows/<id>.yaml` or `.yml` directly. The summary omits shell commands. Check conditions, command flags and exit behavior. If these explain the result, stop here. A green run alone cannot prove which commands ran.
- **Engine semantics:** Only when requested or unresolved, check the relevant branches together under `services/workflow/`. Find `continueOnError` and job completion in `daemon/src/worker.ts`, then `checkRunCompletion` in `engine/src/engine.ts`. Distinguish step, job and run status. Follow helper calls as needed.

Without MCP start with the local definition. Cite what you inspected and flag missing evidence. Do not start a run for a read-only question.
