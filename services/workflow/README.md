# KB Labs Workflow Engine

Project-scoped workflow orchestration daemon and CLI (`workflow`) for declarative multi-step YAML pipelines, background job queues, cron schedules, event triggers, and approval gates.

## 1. What it solves

Workflow Engine executes multi-step DAG pipelines, retries, human sign-off gates, recurring `.kb/crons/*.yml` schedules, and domain-event triggers inside a managed project runtime with durable run history in `documentDatabase`. It operates identically in `local` (Solo) and `secured` (Team/Enterprise) deployments through the Gateway project API (`/api/v1/projects/{projectId}/workflow/...`).

## 2. Install & trust

Workflow Engine ships pre-installed in the **Core 4 Default Bundle** alongside `@kb-labs/workflow-studio` (`kb-create install --preset ai-control-plane` and `team-gateway`). No separate Marketplace installation is required for core workflow execution.

Verify that the workflow daemon is reachable for your registered project:

```bash
kb workflow health --json
kb workflow metrics --json
```

Expected health output:

```json
{
  "ok": true,
  "data": {
    "status": "ok"
  }
}
```

When you install third-party or official Marketplace plugins that contribute workflow templates or step handlers (for example `@kb-labs/release`), `kb marketplace install` enforces signature/integrity pins and `PermissionDiffGate` before those templates become runnable.

## 3. Configuration

**No API keys required.** Declarative YAML workflows, shell/builtin steps, cron schedules, and approval gates run with zero LLM or embeddings API keys on default SQLite and filesystem storage. An external credential is needed only if a specific workflow step invokes a plugin or adapter that requires one.

### Project workflow and cron files

Place workflow definitions in `.kb/workflows/<id>.yaml` (or scaffold a starter with `kb workflow create`) and recurring schedules in `.kb/crons/<id>.yml`:

```yaml
# .kb/workflows/verify-repo.yaml
name: verify-repo
version: 1.0.0
on:
  manual: true
jobs:
  verify:
    runsOn: local
    steps:
      - name: Run unit tests
        uses: builtin:shell
        with:
          command: pnpm test
      - name: Release sign-off
        uses: builtin:approval
        with:
          message: Approve deployment after green tests
```

```yaml
# .kb/crons/nightly-verify.yml
schedule: "0 2 * * *"
timezone: "UTC"
workflow: verify-repo
input:
  environment: staging
enabled: true
```

### Daemon runtime environment (operator-managed)

The KB Labs host manages the daemon automatically; operators overriding standalone service settings use:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` | `7778` | Internal HTTP bind port behind the Gateway |
| `WORKFLOW_HOST` | `127.0.0.1` | Loopback bind address (external traffic enters via Gateway) |

## 4. Commands, MCP tools & Studio pages

### CLI commands

Scaffold, validate, execute, and inspect workflows from any registered project directory:

```bash
# Scaffold an example workflow and validate schema syntax locally
kb workflow create
kb workflow lint

# Discover registered project and plugin workflow definitions
kb workflow defs list --json
kb workflow defs view verify-repo --json

# Trigger a workflow run and inspect status or failed step logs
kb workflow run --workflow-id=verify-repo --input='{"environment":"staging"}' --json
kb workflow runs list --status=failed --limit=5 --json
kb workflow runs view <runId>
kb workflow runs logs <runId> --log-failed
kb workflow runs watch <runId>

# Resolve a pending builtin:approval gate or manage run lifecycle
kb workflow runs approve <runId> --job-id=verify --step-id=release-sign-off --action=approve
kb workflow runs rerun <runId>
kb workflow runs restart <runId>
kb workflow runs cancel <runId>

# Manage cron schedules, event triggers, deliveries, and raw jobs
kb workflow crons list --json
kb workflow crons enable nightly-verify
kb workflow crons disable nightly-verify
kb workflow triggers list --json
kb workflow deliveries list --json
kb workflow job list --json
kb workflow job status <jobId>
kb workflow log show <jobId>
```

Expected verification output from `kb workflow lint --json`:

```json
{
  "ok": true
}
```

### Exposed MCP tools

The Gateway MCP server derives project-scoped service tools directly from `workflowServiceCommands`:

- Run & definition tools: `workflow__workflow_run`, `workflow__workflow_runs_list`, `workflow__workflow_runs_view`, `workflow__workflow_runs_logs`, `workflow__workflow_runs_status`, `workflow__workflow_runs_approve`, `workflow__workflow_runs_rerun`, `workflow__workflow_runs_restart`, `workflow__workflow_runs_cancel`, `workflow__workflow_defs_list`, `workflow__workflow_defs_view`
- Schedule & trigger tools: `workflow__workflow_crons_list`, `workflow__workflow_crons_enable`, `workflow__workflow_crons_disable`, `workflow__workflow_triggers_list`, `workflow__workflow_triggers_enable`, `workflow__workflow_triggers_disable`, `workflow__workflow_triggers_test`, `workflow__workflow_triggers_import`, `workflow__workflow_deliveries_list`, `workflow__workflow_deliveries_replay`, plus `kb_trigger_propose` (submits a non-mutating operator proposal for human review)
- Queue & health tools: `workflow__workflow_job_list`, `workflow__workflow_job_status`, `workflow__workflow_job_run`, `workflow__workflow_log_show`, `workflow__workflow_health`, `workflow__workflow_metrics`

### Studio pages (`@kb-labs/workflow-studio`)

| Page | Route | Purpose |
| :--- | :--- | :--- |
| Overview | `/p/workflows` | Queue health, active runs, and recent activity |
| Runs & Run Detail | `/p/workflows/runs`, `/p/workflows/runs/:runId` | Status filters, step timelines, live SSE logs, and approval gates |
| Definitions & Detail | `/p/workflows/definitions`, `/p/workflows/definitions/:workflowId` | Project and plugin workflow catalog with input schemas |
| Jobs | `/p/workflows/jobs` | Active and historical raw job queue browser |
| Triggers & Schedules | `/p/workflows/triggers`, `/p/workflows/crons` | Domain-event triggers, delivery replay, and cron toggles |
| Visual Workflow Studio | `/p/workflows/studio`, `/p/workflows/studio/:workflowId` | Interactive DAG canvas and round-trip YAML editor |

## 5. Permissions & security

- **Gateway perimeter:** Clients never connect to daemon port `7778` or `/tmp/kb-${KB_SOCKET_HASH}/workflow.sock` directly. All CLI, Studio, and MCP calls traverse `/api/v1/projects/{projectId}/workflow/...` under the project's authentication and RBAC policy.
- **RBAC roles in `secured` mode:**
  - `viewer`: read-only access (`workflows:read`) to definitions, runs, logs, crons, and Activity references.
  - `developer`: run workflows, inspect logs, and manage development runs within caller permission bounds.
  - `project-admin` / `org-admin`: manage project triggers, `AutomationGrant` bindings, YAML trigger imports, dead-letter delivery replays, and approvals.
- **Authority continuity & `operatorOnly` gates:** Interactive workflow runs persist an immutable `InitiatingPrincipalRef` and re-verify the originating session or `kbl_pat_*` token before every protected step, retry, or child run (revoked credentials fail closed with `403 KB_AUTH_FORBIDDEN`). Persistent cron and event-trigger runs execute under explicit project-bound `AutomationGrant` ceilings. `operatorOnly` approval prompts and trigger proposals require a verified human `browser-operator` session.

## 6. Troubleshooting

| Error code | Cause | Fix |
| :--- | :--- | :--- |
| `404 KB_RUNTIME_WORKFLOW_NOT_FOUND` | Requested `--workflow-id` is not registered in the active project | List valid IDs with `kb workflow defs list --json` and check `.kb/workflows/*.yaml` using `kb workflow lint` |
| `400 KB_RUNTIME_WORKFLOW_INPUT_INVALID` | Required workflow inputs are missing or fail schema validation | Inspect the input schema via `kb workflow defs view <id> --json` and pass `--input='{"key":"value"}'` |
| `409 KB_RUNTIME_APPROVAL_NOT_PENDING` | Approval resolution targeted a step that is not waiting for sign-off | Check the live step status with `kb workflow runs view <runId>` |
| `409 KB_RUNTIME_CRON_PLUGIN_READ_ONLY` | Attempted to toggle a plugin-contributed cron via the project cron API | Plugin manifest crons are read-only; create a project cron in `.kb/crons/<id>.yml` or update the owning plugin configuration |
| `403 KB_AUTH_FORBIDDEN` | Caller lacks project workflow permission, initiating PAT was revoked, or non-browser token attempted an `operatorOnly` action | Sign in via Studio to resolve `operatorOnly` approvals or mint an appropriately scoped token with `kb auth tokens` |
| `503 KB_RUNTIME_CRON_SCHEDULER_UNAVAILABLE` | Project workflow runtime is starting or unhealthy | Check daemon readiness with `kb workflow health` and inspect logs via `kb logs query --level error` |

Full guide and authoring reference: [Run Workflows](https://docs.kblabs.ru/en/use/workflows) · [Build Your First Workflow](https://docs.kblabs.ru/en/build/first-workflow) · [KB Labs Docs](https://docs.kblabs.ru)
