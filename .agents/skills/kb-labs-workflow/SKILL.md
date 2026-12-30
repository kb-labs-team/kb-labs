---
name: kb-labs-workflow
description: Create and validate KB Labs workflows, inspect runs and logs, explain failed or skipped steps. For GitHub Actions use kb-labs-ci.
---

# KB Labs workflows

Use the project checkout. In an installed project run `kb` from its root. In the platform repository use `pnpm -s kb`. Use the matching read-only MCP tool when available. Start a run only on request.

## Inspect a run

For a known run ID go directly to `workflow__workflow_runs_logs` or `kb workflow runs logs <runId> --json`. To find the latest failed run use `workflow__workflow_runs_list` or `kb workflow runs list --workflow <id> --status failed --limit 1 --json`. Check the run ID, inputs, step, output and exit status. Distinguish observed errors from inferred causes. Check for truncation.

For a definition use `workflow__workflow_defs_view` or `kb workflow defs view --id <id> --json`. Read the local YAML for commands, conditions and exit behavior missing from the summary. List definitions only for unknown IDs. For engine questions in the platform repository check `continueOnError` and job completion under `services/workflow/daemon/src/`.

## Create a standalone workflow

Check for an existing `.kb/workflows/<id>.yaml` or `.yml`. A minimal manual definition looks like this.

```yaml
id: example
name: Example
version: '1.0'
on:
  manual: true
inputs:
  message:
    type: string
    required: true
jobs:
  show:
    runsOn: local
    steps:
      - name: Show message
        env:
          MESSAGE: ${{ inputs.message }}
        run: |
          printf '%s\n' "$MESSAGE"
```

Pass inputs as environment variables and quote them in shell commands. Run `kb workflow lint --strict --json` first. Once validation succeeds, inspect the definition by ID to confirm registration. Report validation, registration and actual execution separately.
