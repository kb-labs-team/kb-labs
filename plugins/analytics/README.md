# @kb-labs/analytics

Local-first project telemetry, event explorer, and LLM/embeddings usage and cost reports across CLI, MCP, and KB Labs Studio.

## 1. What it solves

`@kb-labs/analytics` aggregates measured platform events, 7-day UTC usage trends, per-model token and embeddings volume, and pricing coverage for each registered project without shipping telemetry to an external cloud. It works identically in `local` (Solo) and `secured` (Team/Enterprise) deployments.

## 2. Install & trust

`@kb-labs/analytics` ships pre-installed in the **Core 4 Default Bundle** (`kb-create install --preset ai-control-plane` and `team-gateway`).

Verify that the plugin is active for your project:

```bash
kb marketplace info @kb-labs/analytics --json
kb analytics overview show --json
```

Expected output fields from `kb analytics overview show --json`:

```json
{
  "ok": true,
  "data": {
    "windowDays": 7
  }
}
```

Standalone Marketplace updates (`kb marketplace update @kb-labs/analytics`) verify package integrity and pass through `PermissionDiffGate`, requiring `--approve-permissions` if manifest capabilities ever expand.

## 3. Configuration

**No API keys required.** `@kb-labs/analytics` declares `platform: { requires: [], optional: [] }` and zero required `manifest.settings` fields. It reads telemetry directly from the platform `analytics` adapter.

To retain analytics history across host restarts (instead of volatile in-memory storage), bind the SQLite analytics adapter in `kb.config.jsonc` at platform scope:

```bash
kb marketplace install @kb-labs/adapters-analytics-sqlite --scope platform
kb marketplace bind analytics @kb-labs/adapters-analytics-sqlite
```

Equivalent `kb.config.jsonc` platform adapter section:

```jsonc
{
  "platform": {
    "adapters": {
      "analytics": "@kb-labs/adapters-analytics-sqlite"
    }
  }
}
```

## 4. Commands, MCP tools & Studio pages

### CLI commands

Inspect 7-day overview metrics, browse filtered event summaries, or generate daily LLM and embeddings spending reports (`--days` supports `1` to `31`, `--end-date` is inclusive UTC `YYYY-MM-DD`):

```bash
# Compare the last 7 UTC calendar days against the preceding 7 days
kb analytics overview show --json

# Default 7-day LLM token and cost report
kb analytics report show --json

# Filter embeddings usage for a closed UTC period and specific model
kb analytics report show --resource embeddings --days 7 --end-date 2026-12-15 --model text-embedding-3-small --json

# Scope LLM spend to a single agent run
kb analytics report show --resource llm --run-id <run-id> --json

# List up to 100 event summaries filtered by type, source, actor, or ISO window
kb analytics events list --type llm.completion.completed --source studio --limit 50 --json
```

Expected report output structure:

```json
{
  "ok": true,
  "data": {
    "resource": "llm",
    "days": 7,
    "pricingCoverage": 1
  }
}
```

### Exposed MCP tools

The Gateway MCP server exposes three read-only tools for agents:

- `kb-labs-analytics__analytics_overview_show`: 7-day vs previous 7-day project statistics
- `kb-labs-analytics__analytics_report_show`: LLM or embeddings spend, daily totals, model breakdown, and pricing coverage (`resource`, `days`, `end-date`, `run-id`, `model`)
- `kb-labs-analytics__analytics_events_list`: filtered project event summaries without raw payloads (`type`, `source`, `actor`, `from`, `to`, `limit`, `offset`)

### Studio pages & REST routes

Mounted under **Insights -> Analytics** in Studio and `/v1/plugins/analytics` over project-scoped REST (`/api/v1/projects/{projectId}/rest/plugins/analytics/...`):

| Surface | Route / Path | Purpose |
| :--- | :--- | :--- |
| Overview | `/p/analytics/overview` | Adapter persistence health, 7-day UTC comparison cards, and recent activity |
| Events | `/p/analytics/events` | Filterable event table (`max 100` per page) with detail drawer for individual payloads |
| AI spend | `/p/analytics/llm` | Daily LLM token spend, pricing coverage ratio, and per-model cost breakdown |
| Embeddings | `/p/analytics/embeddings` | Daily embeddings volume, pricing coverage, and model breakdown |
| REST endpoints | `GET /overview`, `GET /report`, `GET /events` | Backing JSON endpoints for Studio and automation |

## 5. Permissions & security

### Manifest capabilities (`kb.plugin/3`)

| Capability | Declared scope | Purpose |
| :--- | :--- | :--- |
| Filesystem / Shell / Network | None | Zero filesystem writes, zero shell execution, zero outbound network access |
| Platform (`analyticsRead`) | `llm.completion.completed`, `llm.chatWithTools.completed`, `llm.stream.completed`, `embeddings.embed.completed`, `embeddings.embedBatch.completed`, `projectStats`, `projectEvents` | Read-only access to project-scoped analytics records |
| Quotas | `30000 ms` (30s), `256 MB` RAM | Bounded reporting queries |

### RBAC & data boundaries (`secured` mode)

- Every CLI, MCP, REST, and Studio request requires `plugin:@kb-labs/analytics:access` on the target project (`viewer`, `developer`, and `project-admin` roles).
- All queries execute inside the caller's `(tenantId, projectId)` `ExecutionScope`, preventing cross-project telemetry reads.
- CLI and MCP `analytics events list` responses omit raw event `payload` fields by manifest permission (`projectEvents: true` without `payload: true`), keeping sensitive prompt or metadata payloads out of broad agent summaries.

## 6. Troubleshooting

| Error code | Cause | Fix |
| :--- | :--- | :--- |
| `KB_ANALYTICS_PERSISTENCE_VOLATILE` (warning) | In-memory analytics adapter is active; history resets when the host restarts | Run `kb marketplace install @kb-labs/adapters-analytics-sqlite --scope platform` and `kb marketplace bind analytics @kb-labs/adapters-analytics-sqlite` |
| `501 KB_ANALYTICS_STATS_UNSUPPORTED` | Bound analytics adapter does not implement aggregate `getStats()` | Bind `@kb-labs/adapters-analytics-sqlite` under `platform.adapters.analytics` in `kb.config.jsonc` |
| `403 KB_AUTH_FORBIDDEN` | Plugin is disabled for the project or caller lacks `plugin:@kb-labs/analytics:access` | Enable `@kb-labs/analytics` for the project or grant `viewer` / `developer` access in `/admin/roles` |
| `400 KB_RUNTIME_INPUT_INVALID` | `--days` outside `1..31` or malformed `--end-date` (`YYYY-MM-DD`) | Pass `--days` between `1` and `31` and an ISO UTC date such as `--end-date 2026-12-15` |
| `409 KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED` | Package update expands manifest permissions | Review the permission diff and run `kb marketplace update @kb-labs/analytics --approve-permissions` |

Full guide and diagnostics reference: [Settings & Diagnostics](https://docs.kblabs.ru/en/use/settings-and-diagnostics) · [KB Labs Docs](https://docs.kblabs.ru)
