# @kb-labs/workflow-studio

Federated KB Labs Studio UI plugin (`kb.plugin/3`) providing the Workflows dashboard, run timelines, approval gates, trigger and cron managers, and the Visual Workflow Studio DAG editor.

## 1. What it solves

`@kb-labs/workflow-studio` renders the project-scoped Workflows experience inside KB Labs Studio, combining real-time SSE run inspection, step approval prompts, trigger/cron management, and round-trip visual YAML authoring. It works identically in `local` (Solo) and `secured` (Team/Enterprise) deployments on top of the built-in Workflow Engine.

## 2. Install & trust

`@kb-labs/workflow-studio` ships pre-installed in the **Core 4 Default Bundle** (`kb-create install --preset ai-control-plane` and `team-gateway`) and loads into Studio via Rspack Module Federation (`remoteName: "workflowPlugin"`).

Verify package registration and Studio routes from a registered project:

```bash
kb marketplace info @kb-labs/workflow-studio --json
kb workflow health --json
```

Expected output fields from `kb marketplace info @kb-labs/workflow-studio --json`:

```json
{
  "ok": true,
  "data": {
    "id": "@kb-labs/workflow-studio",
    "schema": "kb.plugin/3"
  }
}
```

If updated independently through Marketplace, package signature pins and `PermissionDiffGate` verify the manifest before activating the updated UI bundle (`kb marketplace update @kb-labs/workflow-studio --approve-permissions`).

## 3. Configuration

**No API keys required.** `@kb-labs/workflow-studio` defines zero `manifest.settings` keys and requires no external LLM, embeddings, or cloud credentials.

- Language (`en`, `ru`) and theme preferences follow the user's Studio settings automatically.
- Visual Workflow Studio reads and writes standard project workflow specs under `.kb/workflows/<id>.yaml` and displays project schedules from `.kb/crons/<id>.yml`:

```yaml
# .kb/workflows/release-check.yaml
name: release-check
version: 1.0.0
on:
  manual: true
jobs:
  checks:
    runsOn: local
    steps:
      - name: Lint and test
        uses: builtin:shell
        with:
          command: pnpm test
```

## 4. Commands, MCP tools & Studio pages

### Studio pages

`@kb-labs/workflow-studio` mounts 10 routes under the Studio **Work -> Workflows** navigation section:

| Page ID | Route | Query keys | Purpose |
| :--- | :--- | :--- | :--- |
| `workflows.index` | `/p/workflows` | - | Project workflow overview, queue metrics, and recent runs |
| `workflows.runs` | `/p/workflows/runs` | - | Filterable run history across manual, cron, and trigger runs |
| `workflows.runs.detail` | `/p/workflows/runs/:runId` | - | Step DAG status, live SSE logs, inputs/outputs, and approval actions |
| `workflows.definitions` | `/p/workflows/definitions` | - | Catalog of `.kb/workflows/*.yaml` and plugin workflow templates |
| `workflows.definitions.detail` | `/p/workflows/definitions/:workflowId` | - | Definition spec viewer, run launcher, and definition run history |
| `workflows.jobs` | `/p/workflows/jobs` | - | Active and completed background job queue inspector |
| `workflows.triggers` | `/p/workflows/triggers` | `tab` | Event trigger rules, dry-run tester, proposals, and delivery history |
| `workflows.crons` | `/p/workflows/crons` | - | Project `.kb/crons/*.yml` toggles and read-only plugin schedules |
| `workflow.studio` | `/p/workflows/studio` | `mode`, `run`, `yaml` | Visual Workflow Studio canvas for new pipelines |
| `workflow.studio.detail` | `/p/workflows/studio/:workflowId` | `mode`, `run`, `yaml` | Visual DAG and YAML round-trip editor for an existing definition |

### Paired CLI commands & MCP tools

All actions rendered in `@kb-labs/workflow-studio` map 1-to-1 to the built-in `kb workflow` CLI and Gateway MCP service tools:

```bash
kb workflow defs list --json
kb workflow lint
kb workflow run --workflow-id=release-check --json
kb workflow runs logs <runId> --log-failed
```

- Core MCP tools exposed by the paired Workflow Engine: `workflow__workflow_run`, `workflow__workflow_runs_list`, `workflow__workflow_runs_view`, `workflow__workflow_runs_logs`, `workflow__workflow_runs_approve`, `workflow__workflow_defs_list`, `workflow__workflow_defs_view`, `workflow__workflow_crons_list`, `workflow__workflow_triggers_list`, and `kb_trigger_propose`.

## 5. Permissions & security

- **Zero host privileges in UI:** `@kb-labs/workflow-studio` is a pure Studio V2 UI manifest (`kb.plugin/3`) consuming `@kb-labs/sdk/studio` and `@kb-labs/sdk/studio-canvas`. It declares no direct filesystem, shell, or third-party network capabilities; all operations execute through `/api/v1/projects/{projectId}/workflow/...` on the Gateway.
- **Authenticated bundle & RBAC gates in `secured` mode:**
  - Remote federation chunks are served with `Cache-Control: private, no-store` behind `plugin:@kb-labs/workflow-studio:access`.
  - `viewer` role can inspect definitions, runs, logs, and schedules (`workflows:read`).
  - `developer` and `project-admin` roles can launch runs and edit workflows.
  - `operatorOnly` actions (approving `builtin:approval` gates, confirming `kb_trigger_propose` proposals, importing YAML triggers, and replaying deliveries) require an authenticated human `browser-operator` session (`SameSite=Strict` cookie + CSRF verification).

## 6. Troubleshooting

| Error code | Cause | Fix |
| :--- | :--- | :--- |
| `500 KB_HOST_STUDIO_ASSETS_MISSING` | Studio or federated plugin bundle files are missing on disk | Repair or update the installation with `kb-create doctor --fix` or `kb-create update` |
| `403 KB_AUTH_FORBIDDEN` | Caller lacks `plugin:@kb-labs/workflow-studio:access`, `workflows:read`, or `browser-operator` assurance for approvals | Sign in to Studio with a role granting project workflow access (`/admin/roles`), and resolve approvals from an interactive browser session |
| `404 KB_RUNTIME_WORKFLOW_NOT_FOUND` | Definition route `/p/workflows/definitions/:workflowId` references an unindexed or invalid YAML file | Validate project workflows with `kb workflow lint` and confirm the ID via `kb workflow defs list --json` |
| `409 KB_RUNTIME_APPROVAL_NOT_PENDING` | Step approval button clicked after another operator already resolved or cancelled the run | Refresh `/p/workflows/runs/:runId` or run `kb workflow runs view <runId>` |
| `409 KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED` | Marketplace update expands declared plugin permissions | Review the permission diff and run `kb marketplace update @kb-labs/workflow-studio --approve-permissions` |

Full guide and UI reference: [Workflows Guide](https://docs.kblabs.ru/en/use/workflows) · [Studio UI Kit](https://docs.kblabs.ru/en/build/studio-ui-kit) · [KB Labs Docs](https://docs.kblabs.ru)
