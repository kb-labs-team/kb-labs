# @kb-labs/quality

Polyglot codebase telemetry, architectural zone boundaries, file modularity hotspots, dead-code hygiene, and shrink-only debt ceilings (`ratchets`) across CLI, MCP, and KB Labs Studio.

## 1. What it solves

`@kb-labs/quality` measures line and nesting budgets, Git churn hotspots (`churn * size * nesting`), topological zone dependencies (`JS/TS`, `Go`, `Python`, `Rust`), diff guards, and shrink-only debt ceilings so humans and coding agents stop architectural drift before code merges. It works identically in `local` (Solo) and `secured` (Team/Enterprise) deployments without creating extra tracking files inside your repository.

## 2. Install & trust

`@kb-labs/quality` is an **Official Marketplace Add-on** (not pre-installed in the Core 4 Default Bundle). Install it in 1 click from **Studio -> Marketplace** or via CLI. `PermissionDiffGate` and Registry signature/integrity checks verify its read-only workspace and bounded tool permissions during installation:

```bash
kb marketplace install @kb-labs/quality --approve-permissions
kb marketplace info @kb-labs/quality --json
```

Expected verification output:

```json
{
  "ok": true,
  "data": {
    "id": "@kb-labs/quality",
    "schema": "kb.plugin/3",
    "enabled": true
  }
}
```

## 3. Configuration

**No API keys required.** `@kb-labs/quality` runs 100% deterministically on local source files, Git history, optional `knip` dead-code scans, and the platform `cache` and `documentDatabase` adapters (`requires: ["cache", "documentDatabase"]`).

Configure modularity budgets, architectural zones, diff guards, and agent guardrails under `plugins.quality` (`configSection: "quality"`) in `.kb/kb.config.jsonc` or in **Studio -> Quality -> Settings** (`/p/quality?view=settings`). Individual users can override `defaultWindow` (`7d`, `30d`, `90d`) at user scope:

```jsonc
{
  "plugins": {
    "quality": {
      "defaultWindow": "30d",
      "knipMode": "cached",
      "budgets": {
        "prodFileLines": { "warn": 700, "error": 1100 },
        "testFileLines": { "warn": 1000, "error": 1600 },
        "maxNestingWarn": 6
      },
      "classification": {
        "testGlobs": ["**/*.test.*", "**/*.spec.*"],
        "ignoreGlobs": ["**/dist/**", "**/node_modules/**"]
      },
      "zones": [
        {
          "id": "domain",
          "label": "Domain Core",
          "globs": ["src/domain/**"],
          "layer": 1,
          "forbid": ["ui"]
        },
        {
          "id": "ui",
          "label": "UI Layer",
          "globs": ["src/ui/**"],
          "layer": 2
        }
      ],
      "diffGuards": [
        {
          "id": "no-raw-console",
          "title": "Avoid raw console.log in production modules",
          "glob": "src/**/*.ts",
          "pattern": "console.log(",
          "hint": "Use the structured platform logger instead.",
          "enabled": true
        }
      ],
      "agentGuardrails": {
        "blockOversizedGrowth": true,
        "maxOversizedGrowthLines": 20,
        "enforceDiffGuards": true,
        "enforceRatchets": true
      }
    }
  }
}
```

## 4. Commands, MCP tools & Studio pages

### CLI commands

Inspect repository anatomy, fetch pre-edit agent briefs, gate branch diffs, and manage shrink-only debt ceilings:

```bash
# Polyglot LOC anatomy, growth trends, top hotspots, and ratchet burn-down
kb quality overview show --window 30d --json

# Pre-edit file budget headroom, hotspot guidance, and zone import rules for agents
kb quality brief show --paths src/domain/order.ts --json

# Verify current diff + untracked files against budgets, diff guards, zones, and ratchets
kb quality diff --staged --json

# Prioritized refactoring queue (all | hotspots | ratchets | dead-code)
kb quality debt list --kind hotspots --json

# Meta-audit of repository checks, uncovered surfaces, and zone drift
kb quality audit show --json

# Tighten a shrink-only debt ceiling downward in project documentDatabase
kb quality ratchet update --action tighten --standard budgets:prod-file-error --json

# Escalate an operator-only exception request to Studio Activity Inbox and sync decisions
kb quality ratchet request --standard budgets:prod-file-error --reason "Temporary migration adapter" --json
kb quality ratchet sync --json
```

Expected verification output from `kb quality diff --staged --json` when clean:

```json
{
  "ok": true,
  "data": {
    "passed": true,
    "diagnostics": []
  }
}
```

### Exposed MCP tools

Agents connected via the Gateway MCP endpoint automatically discover 8 tools (`kb-labs-quality__<command_path>`):

- Pre-edit & diff gates: `kb-labs-quality__quality_brief_show`, `kb-labs-quality__quality_diff`
- Codebase health & debt queues: `kb-labs-quality__quality_overview_show`, `kb-labs-quality__quality_debt_list`, `kb-labs-quality__quality_audit_show`
- Shrink-only ratchet governance: `kb-labs-quality__quality_ratchet_update`, `kb-labs-quality__quality_ratchet_request`, `kb-labs-quality__quality_ratchet_sync`

### Studio pages & REST routes

| Surface | Route / Path | Purpose |
| :--- | :--- | :--- |
| Quality dashboard | `/p/quality` (`?tab=overview\|architecture\|hotspots\|standards\|history&window=30d`) | Codebase verdict, topological zone graph, hotspot briefs, standards ledger, and commit-keyed burn-down history |
| Quality settings | `/p/quality?view=settings` | Budget threshold dry-run preview, zone/guard editor, and debt-ceiling freeze/tighten controls |
| REST API | `/v1/plugins/quality/*` | `GET /overview`, `/architecture`, `/hotspots`, `/standards`, `/audit`, `/history`, `/settings`; `POST /providers/refresh`, `/settings/preview`, `/ratchets`, `/ratchets/requests`, `/ratchets/requests/sync`; `PUT /settings` |

## 5. Permissions & security

### Manifest capabilities (`kb.plugin/3`)

| Capability | Declared scope | Purpose |
| :--- | :--- | :--- |
| Filesystem (`read`) | `**` (read-only) | Single-pass polyglot file metrics and import parsing (never modifies repository files) |
| Shell | `git`, `knip` (plus workspace check provider binaries) | Rename-aware Git churn/diff inspection and optional Knip dead-code analysis (`32 MiB` output cap) |
| Outbound network | None | Zero outbound network calls |
| Platform services | `cache` (`quality:`), `documentDatabase` (`history`, `exception_requests`, `ratchets`, `settings_state`), `activity`, `analytics` | Snapshot caching, durable ratchet ceilings, and operator Activity Inbox escalations |
| Quotas | `120000 ms` (2 min), `1024 MB` RAM | Large monorepo scans (up to 50,000 files) |

### RBAC roles & ratchet governance (`secured` mode)

- **Tier-1 read access (`plugin:@kb-labs/quality:access`):** Granted to `viewer`, `developer`, and `project-admin` for dashboards, pre-edit briefs, and diff checks.
- **Tier-2 downward tightening (`plugin:@kb-labs/quality:ratchet-tighten`, default grant: `developer`):** Allows tightening debt ceilings downward, refreshing scan providers, and submitting `ratchet request` exception proposals into Studio Activity. Agents and `developer` tokens cannot unilaterally raise an active ceiling.
- **Tier-2 policy management (`plugin:@kb-labs/quality:manage`, default grant: `project-admin` / `org-admin`):** Required to edit `plugins.quality` budgets, zones, or diff guards and to freeze or raise debt ceilings. Exception approvals in Studio Activity enforce `operatorOnly` human browser assurance.

## 6. Troubleshooting

| Error code | Cause | Fix |
| :--- | :--- | :--- |
| `QUALITY_GATE_FAILED` | `kb quality diff` detected a modularity budget breach (`QUALITY_BUDGET_EXCEEDED`, `QUALITY_OVERSIZED_GROWTH`, `QUALITY_DEEP_NESTING`), zone violation, diff guard hit, or ratchet regression | Inspect `diagnostics` in `kb quality diff --json`, run `kb quality brief show --paths <file> --json` for decomposition guidance, or request a human operator exception with `kb quality ratchet request` |
| `QUALITY_PROVIDER_UNAVAILABLE` | Optional dead-code tool (`knip`) is not installed in the target workspace | Install `knip` in workspace devDependencies or set `"knipMode": "disabled"` under `plugins.quality` |
| `403 KB_AUTH_FORBIDDEN` | Caller attempted to freeze/raise a debt ceiling or edit settings without `plugin:@kb-labs/quality:manage` (`project-admin`) | Tighten downward only (`--action tighten`), or submit an exception via `kb quality ratchet request` for a `project-admin` to approve in Studio Activity |
| `409 KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED` | First install or update requires approval for declared `git`/`knip` shell and read permissions | Review the permission diff and run `kb marketplace install @kb-labs/quality --approve-permissions` |
| `400 KB_RUNTIME_INPUT_INVALID` | Missing `--paths` / `--package` on `brief show` or unknown `--standard` ID on `ratchet update` | List active standard IDs via `kb quality debt list --kind ratchets --json` and retry |

Full guide and governance reference: [Code Quality & Ratchets](https://docs.kblabs.ru/en/use/code-quality) · [KB Labs Docs](https://docs.kblabs.ru)
