# @kb-labs/quality

> Polyglot codebase telemetry, architectural zone boundaries, file modularity hotspots, shrink-only debt ceilings, and Studio governance.

---

## Overview

`@kb-labs/quality` is the engineering standards and codebase health control plane for KB Labs repositories:

- **Layer 1 — Zero-Config Polyglot Telemetry**: Deterministic single-pass line/comment/indentation metrics, Tornhill hotspot pressure scoring (`churn × size × nesting`), reverse `--numstat` retroactive Git growth trends, and built-in polyglot (`JS/TS`, `Go`, `Python`, `Rust`) architectural zone & diff-guard enforcement.
- **Layer 2 — Pluggable Standards Providers**: Auto-detects `kb-devkit` (`deps --json`, `check --fast --json`) and `knip` (`--reporter json`) without fabricating scores when providers are absent or unrun.
- **Layer 3 — Shrink-Only Governance**: Stores git-tracked engineering policy and scoped debt ceilings in `.kb/quality.json` (`kb.quality-policy/1`), commit-keyed historical burn-down records in `documentDatabase` (`history` collection), and coordinates concurrent Studio scans via `cache` singleflight locks.

---

## CLI & MCP Surface

| Command | Mode | Description |
| :--- | :--- | :--- |
| `kb quality brief show --paths <csv> --json` | `read` | Pre-edit file budget headroom, hotspot decomposition directives, zone import rules, and active conventions. |
| `kb quality diff [--base <ref>] [--staged] [--strict] --json` | `read` | Verifies `git merge-base` diff + untracked files (`-M` rename-aware); exits `1` with `QUALITY_GATE_FAILED` + `diagnostics` on breach. |
| `kb quality debt list [--kind all\|hotspots\|ratchets\|dead-code] --json` | `read` | Prioritized refactoring queue of modularity hotspots, active debt-ceiling targets, and unused code. |
| `kb quality overview show [--window 7d\|30d\|90d] --json` | `read` | Polyglot LOC anatomy, growth trends, top hotspots, and debt-ceiling burn-down summary. |
| `kb quality ratchet update --action tighten\|freeze\|lock-strict --standard <id> --json` | `mutate` | Freezes, tightens downward, or locks strict (`0`) a scoped debt ceiling in `.kb/quality.json`. |
| `kb quality ratchet request --standard <id> --reason <text> --json` | `mutate` | Escalates an `operatorOnly` debt-ceiling exception request into Studio Activity (`For you`) without mutating `.kb/quality.json`. |
| `kb quality ratchet sync [--request-id <id>] --json` | `mutate` | Reconciles answered operator decisions from Studio Activity into `.kb/quality.json`. |

---

## REST API (`/v1/plugins/quality`)

| Method | Path | RBAC | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/overview` | `access` | Consolidated Overview payload (`verdict`, `metrics`, `trends`, `anatomyByZone`, `anatomyByLanguage`, `topHotspots`, `topCeilings`). |
| `GET` | `/architecture` | `access` | Topological zone layers, outbound edges, boundary breaches, and package cycles. |
| `GET` | `/hotspots` | `access` | Filterable file modularity, Git churn, and nesting hotspots with agent briefs. |
| `GET` | `/standards` | `access` | Engineering standards ledger across builtin, `kb-devkit`, external baselines, and `knip`. |
| `GET` | `/history` | `access` | Commit-keyed Track B history from `documentDatabase` (`workspace: 'none'`). |
| `GET` | `/settings` | `access` | Effective `.kb/quality.json` policy, runtime preferences, and provider health. |
| `POST` | `/providers/refresh` | `ratchet-tighten` | Singleflight-guarded `devkit` / `knip` scan refresh. |
| `POST` | `/settings/preview` | `manage` | Dry-run budget threshold preview with 3-case debt-ceiling transition recommendation. |
| `PUT` | `/settings` | `manage` | Persist `.kb/quality.json` (with read-only workspace `patchJson` fallback). |
| `POST` | `/ratchets` | `ratchet-tighten` / `manage` | Tighten (`ratchet-tighten`), lock strict, or freeze (`manage`) a scoped debt ceiling. |

---

## Platform Requirements

| Capability | Requirement | Purpose |
| :--- | :--- | :--- |
| `cache` | Required | File-stat index (`quality:file-index`), snapshot TTLs, and cross-worker singleflight locks. |
| `documentDatabase` | Required | Commit-keyed Track B ledger (`history` collection, max 500 records). |
| `kvStore`, `analytics`, `logger` | Optional | Optional platform observability and KV extensions. |

---

## License

MIT
