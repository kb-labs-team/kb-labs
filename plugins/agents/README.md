# @kb-labs/agents

Governed coding agents for KB Labs repositories with `execute`, `plan`, `edit`, and `debug` modes, tool approval policies, isolated Git worktrees, file rollback history, and trace diagnostics.

## 1. What it solves

`@kb-labs/agents` runs interactive Studio agent sessions and headless CLI or workflow agent turns over one governed tool catalog, keeping file diffs, execution traces, and per-project approvals auditable. The `native` LLM runner and governed MCP tools work in both `local` (Solo) and `secured` (Team/Enterprise) deployments, whereas local CLI runners (`codex`, `claude`, `agy`) are `local`-mode only and fail closed in `secured` mode before any subprocess spawns.

## 2. Install & trust

`@kb-labs/agents` ships pre-installed in the **Core 4 Default Bundle** (`kb-create install --preset ai-control-plane` and `team-gateway`). You do not need to install it manually on a fresh platform.

Verify the installed package, trust status, and registered routes:

```bash
kb marketplace info @kb-labs/agents --json
```

Expected output fields:

```json
{
  "ok": true,
  "data": {
    "id": "@kb-labs/agents",
    "schema": "kb.plugin/3",
    "enabled": true
  }
}
```

When upgrading `@kb-labs/agents` independently from Marketplace, `PermissionDiffGate` compares the incoming manifest permissions against the installed pin and requires explicit `--approve-permissions` if capabilities expand:

```bash
kb marketplace update @kb-labs/agents --approve-permissions
```

## 3. Configuration

Settings live under `plugins.agents` (`configSection: "agents"`) in `.kb/kb.config.jsonc` or in **Studio -> Agent -> Settings**. Individual developers can override `backends.defaultBackend`, `backends.defaultModel`, `backends.defaultEffort`, and `backends.onboardingDismissed` at user scope without mutating shared repository files:

```jsonc
{
  "plugins": {
    "agents": {
      "backends": {
        "defaultBackend": "native",
        "defaultModel": "gpt-5-codex",
        "defaultEffort": "medium",
        "onboardingDismissed": false
      }
    }
  }
}
```

### API keys & environment variables

- **No API keys required** when running a verified local CLI runner (`codex`, `claude`, or `agy`) in `local` mode with your existing CLI vendor sign-in, or when connecting external MCP clients (`claude`, `codex`, `cursor`, `gemini`, `agy`) via `kb mcp config <client>`.
- **`native` runner (`local` and `secured` modes)** requires a bound platform `llm` adapter and its provider key:

| Variable / Credential | Required | Scope | Purpose |
| :--- | :--- | :--- | :--- |
| `OPENAI_API_KEY` (or bound `llm` adapter key) | For `native` runner | Platform | Powers `native` agent reasoning and safety-classifier scoring in `auto` policy |
| `KB_MCP_TOKEN` / `KB_MCP_TOKEN_<HASH8>` | For external MCP clients | User / Project | Authenticates external coding agents (`claude`, `codex`, `cursor`, `gemini`, `agy`) to the Gateway MCP server |

## 4. Commands, MCP tools & Studio pages

### CLI commands

Discover and verify local CLI runners (`local` mode only), then run tasks or inspect traces:

```bash
# Passive PATH discovery (spawns zero subprocesses)
kb agent backends list --json

# Explicit bounded (<= 10s) readiness check for a local CLI runner
kb agent backends verify --id codex --json

# Run a task in an isolated Git worktree with Ask approvals
kb agent run --task="Add input validation to src/auth.ts" --tool-policy=ask --worktree

# Plan first, then approve and execute
kb agent run --mode=plan --task="Refactor token store" --approve --execute

# Inspect sessions, net diffs, and roll back changes
kb agent sessions list --origin=cli --json
kb agent diff --session-id=<session-id> --aggregate --json
kb agent rollback --session-id=<session-id> --dry-run

# Diagnose token usage, context truncations, or failures from a run trace
kb agent trace stats show --task-id=<task-id> --json
kb agent trace doctor --task-id=<task-id> --json
kb agent quality report show --days=7 --json
```

Expected verification output from `kb agent backends verify --id codex --json`:

```json
{
  "ok": true,
  "data": {
    "id": "codex",
    "status": "ready"
  }
}
```

### Exposed MCP tools

When a project exposes `@kb-labs/agents` over the Gateway MCP endpoint (`kb mcp config claude --json`), the MCP server registers collision-safe tools named `kb-labs-agents__<command_path>`:

- Execution & backends: `kb-labs-agents__agent_run`, `kb-labs-agents__agent_slash_run`, `kb-labs-agents__agent_backends_list`, `kb-labs-agents__agent_backends_verify`
- Sessions & file history: `kb-labs-agents__agent_sessions_list`, `kb-labs-agents__agent_sessions_show`, `kb-labs-agents__agent_sessions_archive`, `kb-labs-agents__agent_sessions_restore`, `kb-labs-agents__agent_sessions_delete`, `kb-labs-agents__agent_history_list`, `kb-labs-agents__agent_diff`, `kb-labs-agents__agent_rollback`
- Trace & quality diagnostics: `kb-labs-agents__agent_trace_stats_show`, `kb-labs-agents__agent_trace_list`, `kb-labs-agents__agent_trace_iteration_show`, `kb-labs-agents__agent_trace_context_show`, `kb-labs-agents__agent_trace_doctor`, `kb-labs-agents__agent_quality_report_show`

When a project's MCP catalog exceeds 32 tools, clients discover and invoke allowed tools through bounded search and call tools.

### Studio pages & REST / WebSocket surface

| Surface | Route / Path | Purpose |
| :--- | :--- | :--- |
| Studio Agent & Settings | `/p/agent` (`?session=<id>&run=<id>&view=settings`) | Chats, branch vs worktree toggle, Ask/Auto/Full tool policy, runner setup, and net-diff review |
| 1-click External MCP Connect | `/account/connections?tab=connect`, `/admin/platform/mcp?tab=connect` | Native MCP configs for `claude`, `codex`, `gemini`, `agy`, and `cursor` with scoped `kbl_pat_*` tokens |
| REST & WebSocket | `/v1/plugins/agents/*`, `/v1/ws/plugins/agents/sessions/:sessionId/stream` | Run control, plan approvals, worktree apply/discard, and live `AgentEvent` streaming |

## 5. Permissions & security

### Manifest capabilities (`kb.plugin/3`)

| Capability | Declared scope | Purpose |
| :--- | :--- | :--- |
| Filesystem (`readWrite`) | `**/*`, `.agent-memory/**` | Workspace edits, isolated worktree patches, and `.agent-memory/memory.json` |
| Environment | `KB_*` | Platform runtime discovery (stripped before spawning local CLI runners) |
| Platform services | `llm`, `cache` (`agent:`), `analytics`, `activity`, `workspace`, `mcp` (`discover`, `call`, `propose`), `documentDatabase` | Model calls, session/turn persistence, tool approval prompts, and governed MCP discovery |
| Shell (`quality report` only) | `sqlite3` (5s timeout) | Local KPI aggregation for `kb agent quality report show` |
| Quotas | `1800000 ms` (30 min), `1024 MB` RAM | Multi-step coding and verification turns |

### RBAC roles & execution boundaries (`secured` mode)

- **Tier-1 access perimeter:** Callers require `plugin:@kb-labs/agents:access` on the target project.
- **Tier-2 granular permissions:**
  - `plugin:@kb-labs/agents:run`, `shell-exec`, `fs-write`, `sessions-delete`: granted by default to the `developer` and `project-admin` roles (`viewer` is read-only).
  - `plugin:@kb-labs/agents:mcp-manage`: granted by default to `project-admin` / `org-admin` for MCP server proposals (`mcp_add`, `mcp_update`, `mcp_remove`).
- **Authoritative thread ceilings:** Thread access profiles (`all`, `dev`, `read-only`) are stored outside the repository checkout; tampering with workspace files cannot widen an active thread's profile.
- **Local CLI runner isolation:** `codex`, `claude`, and `agy` execute only in `local` mode for verified human operators, receive a minimal positive env allowlist (never `KB_*`, `GATEWAY_*`, or provider API keys), and never receive prompt text in `argv`. In `secured` mode, only `native` is exposed.

## 6. Troubleshooting

| Error code | Cause | Fix |
| :--- | :--- | :--- |
| `403 KB_AUTH_FORBIDDEN` | Invoked a local CLI runner (`--backend=codex\|claude\|agy`) in `secured` mode or with a non-human `kbl_pat_*` token, or caller lacks `plugin:@kb-labs/agents:run` | Use `--backend=native` in `secured` mode, sign in as an interactive human operator for local CLI verification, or grant `developer` project access in `/admin/roles`: `kb agent run --backend=native --task="..."` |
| `422 KB_BACKEND_BINARY_MISSING` | Selected local CLI executable is not installed on `PATH` | Install the vendor CLI (`codex`, `claude`, or `agy`), confirm `which codex` succeeds, and re-run `kb agent backends verify --id codex --json` |
| `401 KB_BACKEND_NEEDS_LOGIN` | Local CLI binary is installed but has no active vendor login | Sign in directly in your terminal (for example `codex login`), then run `kb agent backends verify --id codex --json` |
| `504 KB_BACKEND_VERIFY_TIMEOUT` | Local CLI verification exceeded the 10-second deadline | Check network connectivity and local CLI responsiveness, then retry `kb agent backends verify --id <id> --json` |
| `500 KB_ADAPTER_CREDENTIALS_MISSING` (`AdapterCredentialsMissingError`) | `native` runner invoked without credentials for the bound `llm` adapter | Export `OPENAI_API_KEY` (or configure your `llm` adapter secret at platform scope) and restart, or select a verified local CLI runner in `local` mode |
| `409 KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED` | Package update expands manifest permissions | Review the permission diff and re-run `kb marketplace install @kb-labs/agents --approve-permissions` |

Full guide and error reference: [Studio Agents documentation](https://docs.kblabs.ru/en/use/studio-agent) · [KB Labs Docs](https://docs.kblabs.ru)
