# @kb-labs/mind

Hybrid semantic and lexical code search, task-orientation file maps, and citation-grounded RAG answers for KB Labs projects across CLI, MCP, and REST.

## 1. What it solves

`@kb-labs/mind` indexes repository source code and documentation with AST-aware chunking and reciprocal-rank-fusion (vector + BM25) retrieval so developers and coding agents can locate symbols, map unfamiliar tasks, and ask grounded questions with file-and-line provenance. It runs identically in `local` (Solo) and `secured` (Team/Enterprise) deployments.

## 2. Install & trust

`@kb-labs/mind` ships pre-installed in the **Core 4 Default Bundle** (`kb-create install --preset ai-control-plane` and `team-gateway`).

Verify package installation and index health inside a registered project:

```bash
kb marketplace info @kb-labs/mind --json
kb mind status --json
```

Expected output fields from `kb mind status --json`:

```json
{
  "ok": true,
  "data": {
    "defaultIndex": "default"
  }
}
```

Standalone Marketplace updates (`kb marketplace update @kb-labs/mind`) verify package integrity and pass through `PermissionDiffGate` (`--approve-permissions` required if manifest permissions expand).

## 3. Configuration

### Required embeddings & LLM API keys

Unlike the zero-key Core plugins (`@kb-labs/analytics`, `@kb-labs/workflow-studio`, and local-CLI `@kb-labs/agents`), **Mind indexing requires an embeddings provider API key** (such as `OPENAI_API_KEY`) or a configured platform `embeddings` adapter before you run `kb mind index update`.

| Capability / Variable | Required when | Purpose |
| :--- | :--- | :--- |
| `OPENAI_API_KEY` (or bound `embeddings` adapter credential) | **Required before indexing & semantic search** (`mind index update`, `mind index create`, `mind sync add\|update`, `mind search`) | Generates chunk and query embeddings via the platform `embeddings` slot |
| Bound `llm` adapter credential (can share `OPENAI_API_KEY`) | Required for `kb mind ask --mode auto\|thinking` or when `retrieval.hyde` / `retrieval.expand` is `true` | Decomposes multi-hop questions and synthesizes cited answers (`kb mind ask --mode instant` sets `useLLM: false` and skips LLM synthesis) |

### Plugin settings (`kb.config.jsonc`)

Configure named indexes, scopes, AST chunking, retrieval fusion, and answer budgets under `plugins.mind` (`configSection: "mind"`) in `.kb/kb.config.jsonc`:

```jsonc
{
  "plugins": {
    "mind": {
      "defaultIndex": "code",
      "indexes": {
        "code": {
          "label": "Repository Code & Docs",
          "scope": {
            "include": ["src/**", "docs/**"],
            "exclude": ["**/*.test.ts", "dist/**"]
          }
        }
      },
      "chunk": {
        "maxTokens": 400,
        "overlapTokens": 50,
        "ast": true
      },
      "retrieval": {
        "limit": 10,
        "rrfK": 60,
        "rerank": true,
        "dedup": true,
        "hyde": false,
        "expand": false
      },
      "modes": {
        "instant": { "maxChunks": 5, "maxSubqueries": 0, "maxIterations": 0, "useLLM": false },
        "auto": { "maxChunks": 8, "maxSubqueries": 3, "maxIterations": 1, "useLLM": true },
        "thinking": { "maxChunks": 12, "maxSubqueries": 5, "maxIterations": 3, "useLLM": true }
      },
      "confidence": {
        "floor": 0.3
      }
    }
  }
}
```

## 4. Commands, MCP tools & Studio pages

### CLI commands

Build or incrementally sync an index, then run hybrid searches, task maps, or grounded Q&A (`--agent` / `--json` emits compact machine-readable pointers and provenance):

```bash
# Build or refresh an index (requires embeddings adapter credentials)
kb mind index update --index code --scope "src/**" --json

# Full rebuild or drop an index
kb mind index create --index code --full --json
kb mind index delete --index code --yes

# Hybrid semantic + BM25 search
kb mind search --text "token refresh middleware" --index code --snippet line --json

# Grounded Q&A (instant = no LLM call; auto / thinking = LLM synthesis with citations)
kb mind ask --text "how does PAT scope validation work" --index code --mode auto --agent

# Task-orientation file map before starting an edit
kb mind map show --task "add rate limiting to public routes" --index code --json

# Incremental file sync and index health
kb mind sync add src/rate-limit.ts --index code --json
kb mind sync update src/auth.ts --index code --json
kb mind sync delete src/legacy.ts --index code --yes --json
kb mind sync list --index code --json
kb mind sync health show --index code --json
kb mind status --index code --json
```

Expected verification output from `kb mind search --text "token" --index code --json`:

```json
{
  "ok": true,
  "data": {
    "index": "code",
    "results": []
  }
}
```

### Exposed MCP tools

The Gateway MCP server exposes all 12 Mind commands as project-scoped tools for Claude Code, Cursor, Codex, Gemini CLI, and Studio Agents:

- Search, Q&A & task orientation: `kb-labs-mind__mind_search`, `kb-labs-mind__mind_ask`, `kb-labs-mind__mind_map_show`, `kb-labs-mind__mind_status`
- Indexing & incremental sync: `kb-labs-mind__mind_index_update`, `kb-labs-mind__mind_index_create`, `kb-labs-mind__mind_index_delete`, `kb-labs-mind__mind_sync_add`, `kb-labs-mind__mind_sync_update`, `kb-labs-mind__mind_sync_delete`, `kb-labs-mind__mind_sync_list`, `kb-labs-mind__mind_sync_health_show`

### Studio & REST surface

`@kb-labs/mind` is a headless retrieval engine (no standalone Studio sidebar page); Studio Agents (`/p/agent`) and external MCP clients invoke its tools directly, and automation clients can call its project-scoped REST routes under `/v1/plugins/mind` (`POST /index`, `/reindex`, `/search`, `/query`, `/explore`, `/sync/add`, `/sync/update`, `/sync/delete`; `DELETE /drop`; `GET /status`, `/health`, `/sync/list`, `/sync/status`).

## 5. Permissions & security

### Manifest capabilities (`kb.plugin/3`)

| Capability | Declared scope | Purpose |
| :--- | :--- | :--- |
| Filesystem (`readWrite`) | `.kb/mind/**` (plus `kbPlatformPreset`) | Local index manifests and sync state inside `.kb/mind/` |
| Shell / Outbound network | None | Zero shell commands and zero direct plugin `fetch`; embeddings and LLM traffic routes strictly through governed platform adapters |
| Platform services | `cache` (`mind:`), `storage` (required); `embeddings`, `vectorStore` (`mind:`), `llm`, `analytics` (optional slots) | Vector storage, embedding generation, answer synthesis, and query caching |
| Quotas | `600000 ms` (10 min), `512 MB` RAM | Large initial repository indexing runs |

### RBAC & data boundaries (`secured` mode)

- Every CLI, MCP, and REST call requires `plugin:@kb-labs/mind:access` on the target project (`viewer` role for `search`, `ask`, `map show`, `status`; `developer` and `project-admin` for index mutations).
- Vector collections (`mind:`) and cache entries are partitioned by `(tenantId, projectId)` `ExecutionScope`, preventing cross-project retrieval leaks on shared Team or Qdrant deployments.

## 6. Troubleshooting

| Error code | Cause | Fix |
| :--- | :--- | :--- |
| `500 KB_ADAPTER_CREDENTIALS_MISSING` (`AdapterCredentialsMissingError`) | Bound `embeddings` or `llm` adapter is missing its required API key (for example `OPENAI_API_KEY`) | Export `OPENAI_API_KEY` (or configure `platform.adapterOptions.embeddings` at platform scope), restart the host, and rerun `kb mind index update` |
| `404 KB_ADAPTER_NOT_CONFIGURED` | No `embeddings` or `vectorStore` adapter is bound for semantic indexing | Inspect slots with `kb marketplace slots --json` and bind an installed provider via `kb marketplace bind embeddings <package>` |
| `400 KB_RUNTIME_INPUT_INVALID` | Missing `--text` on `search`/`ask`, missing `--task` on `map show`, or missing file paths on `mind sync` | Pass the required flag, for example `kb mind search --text "auth" --json` |
| `403 KB_AUTH_FORBIDDEN` | Caller lacks `plugin:@kb-labs/mind:access` or project write permission for indexing | Check project role grants in `/admin/roles` or authenticate with `kb auth login` |
| `409 KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED` | Marketplace update expands manifest permissions | Review the permission diff and run `kb marketplace update @kb-labs/mind --approve-permissions` |

Full guide and RAG tuning reference: [Semantic Code Search (Mind)](https://docs.kblabs.ru/en/use/semantic-code-search) · [KB Labs Docs](https://docs.kblabs.ru)
