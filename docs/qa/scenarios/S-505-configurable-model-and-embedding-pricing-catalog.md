---
id: S-505
title: Configurable model and embedding pricing catalog with revision-validated financial decisions
persona: platform-operator
area: platform
priority: P0
status: active
release: true
modes: [local, secured]
surfaces: [studio, cli, api, agent]
---

## Goal

Platform operators can view, override, add, mark explicitly free, explain, and reset LLM and embedding tariffs (USD per 1M tokens) in Studio and CLI without editing config files or code. Every execution plane (Gateway, REST, Plugin Runtime, Host IPC, and Analytics) shares one provider-aware, revision-validated, immutable `PricingDecision` and disjoint 6-bucket token calculator (`input`, `cachedInput`, `cacheWrite5m`, `cacheWrite1h`, `output`, `reasoningOutput`), ensuring displayed tariffs, reservations, SSE streaming settlements, receipts, and balances always agree.

## Prerequisites

- [ ] `ADR-0076` Rev 11 hierarchical adapter quotas and `IDocumentDatabase` collections (`quota_pricing_catalog`, `quota_unpriced_observations`, `quota_policy_revisions`, `quota_reservations`, `quota_usage_receipts`) initialized.
- [ ] Built-in pricing catalog seeded with `BUILTIN_PRICING_CATALOG_VERSION` and optional legacy/file config loaded from `platform.core.pricing` (falling back to `platform.pricing` when absent).
- [ ] Gateway configured with dedicated pricing write guard (`platform-settings:write` + human assurance + CSRF on single-tenant; `requireInstallationOperator` on multi-tenant) and effective read endpoint `GET /api/v1/quotas/pricing/effective`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-505.1 | Open `/admin/platform/quotas?tab=pricing` or run `kb quotas pricing list --json` on a fresh installation with no custom overrides | Built-in LLM and embedding tariffs render alongside `builtinCatalogVersion` and `catalogRevision`; existing built-in rates remain unchanged; empty-state remediation card `Needs pricing` stays hidden when zero unresolved observations exist. |
| S-505.2 | Update an existing built-in LLM tariff (for example `gpt-4o-mini` → `$0.20 / $0.80` per 1M) via Studio `Тарифы моделей` drawer | Mutation increments monotonic `catalogRevision`, records an audit event (`quota.pricing.updated`), and converges across Gateway, REST, Plugin Runtime, and Host IPC within `<= 1s` (immediately on revision validation). |
| S-505.3 | Add a custom embedding tariff via `kb quotas pricing set --resource embeddings --provider openai --model custom-embed-v1 --input 0.05 --json`, inspect with `kb quotas pricing explain`, and invoke `embeddings.embedBatch` | CLI, API, and Studio display identical exact decimal strings (`"0.05"` per 1M = `50,000,000 femto_usd/token`); batch settlement charges exact `femto_usd` with zero float drift. |
| S-505.4 | Mark an LLM pattern (`ollama/*`) and an embedding model (`bge-m3`) explicitly free (`--free` / `Бесплатный`), then invoke both with active `ai.cost_nano_usd`, `llm.tokens`, `llm.rpm`, and `per_call` limits | Monetary charge settles at exact `"0"` `femto_usd` (`isFree: true`, `isPriced: true`) while `llm.tokens`, `llm.rpm`, and `per_call` limits continue to enforce independently. Free badges render neutrally (never celebratory green). |
| S-505.5 | Exhaust the caller's `ai.cost_nano_usd` budget, then invoke an explicitly free model and a paid model | The explicitly free model (`0n` hold) succeeds against the exhausted monetary budget; the paid model fails closed with `429 KB_QUOTA_EXCEEDED`. |
| S-505.6 | Set a paid override on `gpt-4o-mini` while upstream reports `costUsd: 0`; separately set a free override while upstream reports `costUsd: "0.025"` | Paid override charges the exact override rate (`pricingSource: "override"`) ignoring provider `costUsd: 0`. Free override charges exact `"0"` while persisting `reportedProviderCostFemto: "25000000000000"` on the receipt for operational review. |
| S-505.7 | Configure distinct tariffs for the same model ID on two providers (`openai` vs `vibeproxy` vs `local`) and issue a Gateway request with fallback routing where primary is free and fallback is paid | `explain` and runtime resolve by `(installationId, resource, providerKey, modelPattern)`. Gateway reserves the `max` ceiling across eligible candidate targets (or re-admits before switching under zero-liability retry) so a free primary never authorizes an unreserved paid fallback. |
| S-505.8 | Race a stale cached pricing snapshot against a committed tariff change; separately change a tariff mid-stream and kill/recover a dispatched Host process | `tx1` checks `pricingDecision.catalogRevision` against `pricing:${installationId}` inside the transaction and throws `409 KB_QUOTA_PRICING_REVISION_CONFLICT` for bounded refresh+retry — zero stale `$0` admission. Mid-stream and post-crash settlements use the reservation's immutable pinned `PricingDecision`. Catalog mutations never reprice historical receipts while fenced manual corrections preserve original `pricingDecision`. |
| S-505.9 | Invoke LLM calls across Gateway, REST, Plugin Runtime, and Host IPC returning inclusive/disjoint `input`, `cachedInput`, `cacheWrite5m`, `cacheWrite1h`, `output`, and `reasoningOutput` tokens | One shared 6-bucket normalizer and exact BigInt calculator produce identical `femto_usd` charges on every execution plane (no double-counting cached reads, no dropped cache writes or reasoning tokens). |
| S-505.10 | Stream an LLM completion through Gateway `/api/v1/llm/chat/completions` with `stream_options: { include_usage: true }` (a) when upstream emits terminal `usage` and (b) when upstream omits terminal `usage` | Case (a) settles `verified` from terminal `onUsage` tokens and emits the terminal OpenAI `usage` SSE chunk before `[DONE]`. Case (b) calls `markPendingReconciliation` rather than settling UTF-8 byte counts as verified output tokens. |
| S-505.11 | Submit negative rates, scientific notation (`1e-5`), `> 9` fractional digits, `> $10,000 / 1M`, bare `*`, short prefix (`a*`), embedded wildcard (`gpt-*-mini`), and valid minimum positive rate `"0.000000001"` | Invalid inputs fail with `400 KB_QUOTA_INVALID_PRICING_RATE`. `"0.000000001"` per 1M maps to exact `1 femto_usd/token` and stays distinct from free (never rendered as `$0.00`). Within each `(source, providerKey)`, exact matches beat dated snapshots which beat longest literal prefix. |
| S-505.12 | Issue concurrent edits with stale `If-Match` / `expectedRevision`, then run `remove_override`, `restore_builtin` (over a `platform.core.pricing` seed), `delete` custom rule, and atomic `reset-all`, and restart the server | Stale mutations fail with `412 KB_QUOTA_PRICING_PRECONDITION_FAILED`. `restore_builtin` persists a tombstone suppressing the config seed across restarts without editing `kb.config.json`. `reset-all` clears overrides atomically while bumping `catalogRevision` monotonically. |
| S-505.13 | Invoke an unknown model under `hard` deny policy, `warn` policy, and `allow_with_max_fallback` policy in two separate tenants; then configure a tariff for the model in tenant A | Observations record in `quota_unpriced_observations` scoped strictly by `tenantId` (zero cross-tenant model-name or count disclosure). Setting the tariff resolves the `Needs pricing` item immediately without rewriting historical receipts. |
| S-505.14 | Test pricing endpoints as `project-admin` (has `quotas:write`), `developer`, `viewer`, `kbl_pat_*`, `kbl_app_*`, single-tenant owner, and multi-tenant `installationOperator` | Only authorized installation operators (or human `platform-settings:write` + CSRF on single-tenant) can mutate pricing; `project-admin`, `developer`, `viewer`, `kbl_pat_*`, and `kbl_app_*` receive `403` + audit denial. Any authenticated `developer`/`viewer` can read `GET /api/v1/quotas/pricing/effective`. |
| S-505.15 | Open Studio `/admin/platform/quotas?tab=pricing`, edit/create a tariff with the drawer (including `Cache & reasoning tokens` accordion and live `10,000 in + 2,000 out` preview), preview a broad free prefix rule, open a context-specific reset confirm modal, and navigate from `Adapters` (`LLM` & `Embeddings`) drawers | Drawer enforces exact BigInt live preview, server impact preview for wildcard/free rules, confirm modal stacked above drawer (`z-index`), and collision-free deep link `?tab=pricing&pricingResource=...&pricingModel=...&pricingProvider=...` without triggering the quota policy editor (`?resource=llm`). |

## Related cases

- [S-499](./S-499-local-zero-friction-and-personal-guardrails.md) — Opt-in local personal guardrails.
- [S-500](./S-500-financial-ledger-precision-and-llm-embeddings-accounting.md) — Financial ledger precision, 3-commit fencing, and SSE reconciliation.
- [S-503](./S-503-quotas-studio-hub-and-spokes-ux.md) — Studio Quotas Hub & Spokes UX.
