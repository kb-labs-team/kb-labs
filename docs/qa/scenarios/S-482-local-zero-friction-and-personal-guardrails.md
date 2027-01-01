---
id: S-482
title: Local zero-friction unlimited defaults and opt-in personal guardrails
persona: solo-developer
area: platform
priority: P0
status: active
release: true
modes: [local]
surfaces: [cli, studio, api, agent]
---

## Goal

Solo developers in `local` mode experience zero setup, zero artificial rejections, and zero quota UI clutter by default across all 10 governed resource surfaces, while gaining a 2-click opt-in personal spend/token guardrail with cross-process fast-path invalidation, exact `bigint` `femto_usd`→`nano_usd` accounting, strict worst-case hard-cap reservation with pre-I/O `tx_dispatch` fencing (`0` overdraft), deduplicated `80%` warnings, fast non-retryable `100%` stops, pinned `resetGeneration` isolation, and instant return to unlimited mode.

## Prerequisites

- [ ] Clean `local`-mode platform installation (`auth: off`).
- [ ] For steps exercising live `llm`, `embeddings`, `storage`, and `notifier` calls (`S-482.1` configured profile through `S-482.8`), `tools/kb-testservices` `llm` (with lossless aggregate counters and SSE `include_usage`), `s3`, and `telegram` protocol doubles are configured alongside `UsagePricingConfig` (`text-embedding-3-small` at `$0.02/1M`, `gpt-4o-mini` cached input at `$0.075/1M`). Clean unconfigured install behavior (optional OpenAI credentials) is verified separately per `S-348`.
- [ ] Persistent SQLite `documentDatabase` and `kvStore` enabled.

## Steps

| # | Action | Expected |
|---|---|---|
| S-482.1 | On a `local` installation configured with `kb-testservices`, run one baseline call across all 10 governed resource surfaces (`llm`, `embeddings`, `vectorStore`, `storage`, `runtime.fs`, `documentDatabase`, `kvStore`, `notifier`, `eventBus`, `cache`); run `kb quotas status --json` and inspect Studio Agent Chat | `kb quotas status --json` exits `0` with `activePolicies: 0`, `effectiveMode: "unlimited"`, and zero quota policy/balance DB lookups on the local unlimited fast path. All 10 surfaces succeed with zero `429` rejections, and Studio renders zero quota banners or composer pills. |
| S-482.2 | With the host already running on the `activePolicies === 0` fast path, create a personal daily AI spend guardrail (`$15.00/day` UTC, `mode: "hard"`, `thresholdsPct: [80, 100]`) via CLI (`kb quotas set --scope tenant --resource ai --metric ai.cost_nano_usd --window day --limit 15 --unit usd --mode hard --thresholds 80,100`) or Studio `/admin/platform/quotas`; observe enforcement without restart, then restart the host | Running host detects the `PRAGMA data_version` / shared revision change and invalidates its cached `activePolicies === 0` fast path within **`<= 250 ms`** (no restart required to begin enforcing). Policy also persists across host restart with incremented `quotaPolicyRevision`, `activePolicies: 1`, canonical UTC `windowBucketKey`, and a transactional `origin: "platform"` audit record in `logs` (`quota.policy.created`). |
| S-482.3 | Execute exactly `600` `embeddings.embed` calls (`text-embedding-3-small`, `30` tokens each = `600 nano_usd` each = `360,000 nano_usd`) and `400` cached `llm.complete` calls (`gpt-4o-mini`, `10` cached input tokens + `0` output = `750 nano_usd` each = `300,000 nano_usd`); query `kb quotas status --json` | Settled `ai.cost_nano_usd` equals exact decimal string `"660000"` (`0` floor truncation loss, `0` ceil overcharge, `0` float drift), matching the `llm` testservice lossless aggregate counters. |
| S-482.4 | Consume past `80%` (`>= $12.00`) of the personal daily guardrail via deterministic LLM calls and inspect Studio Agent Chat, `Activity`, and the `telegram` testservice | Studio Agent Chat composer shows the calm amber usage pill (`>= 80%`) displaying `Settled · Reserved · Available`. `Activity` and `INotifier` receive **exactly 1** durable `80%` alert from `quota_alert_outbox` for the day window; subsequent calls between `80%` and `99%` emit zero duplicate alerts. |
| S-482.5 | At exactly `97%` (`$14.55 / $15.00`) settled (`$0.45` remaining), launch a bounded `llm.stream` turn whose pinned `max_tokens` worst-case reservation is `$0.45` (so `settled <= held` is guaranteed) and whose output settles at `$15.00` (`100%`) | `tx1`, broker permit acquisition, and `tx_dispatch` complete before SSE `HTTP 200` headers; the stream completes cleanly without TCP truncation, settles at exact **`$15.00` (`0` overdraft)**, and enqueues exactly 1 `100%` `quota.exhausted` alert. |
| S-482.6 | Attempt the next agent turn or CLI LLM command while settled balance is `$15.00 / $15.00` | Server-side admission rejects immediately (`< 50 ms` server latency) with HTTP `429` and `KB_QUOTA_EXCEEDED` (`retryable: false`, exact `used`, `limit`, UTC `resetsAt`, and actionable hint). Upstream `llm` testservice records **0** new HTTP requests, `ResourceBroker` executes **0** retries, and chat transcript and git worktree edits stay intact. |
| S-482.7 | Switch the existing policy from `mode: "hard"` to `mode: "warn"` via `kb quotas set` (keeping the `$15.00/day` limit unchanged) and execute additional LLM calls | Non-blocking `mode: "warn"` admits calls even when `availableFemto < requestedHoldFemto`; `policyOverageNano` (`max(0n, settledNano - effectiveLimitNano)`, serialized as `overageNanoUsd`) accumulates accurately without inflating `providerMismatchDebtFemto` or firing a duplicate `100%` alert (mode-only edits preserve `crossed` threshold state). |
| S-482.8 | Hold one in-flight call dispatched under `resetGeneration = 0` at a testservice barrier; run `kb quotas reset-window --id <policyId> --json` (`resetGeneration = 1`), restore `mode: "hard"`, let the in-flight call settle, and send a new LLM request | Active `quota_balances.resetGeneration` increments to `1` (resetting available balance to `$15.00` without erasing historical `quota_usage_receipts`). The in-flight generation-`0` call settles strictly into pinned `resetGeneration = 0` (**`0` debit and `0` alert crossover on the fresh generation-`1` window** because `quota_threshold_states` is keyed by `resetGeneration`). Generation `1` starts `armed` (`alertGeneration++`), audit log records `quota.window.reset`, and the next LLM call succeeds. |
| S-482.9 | Run `kb quotas unset --id <policyId> --json` and refresh Studio | Installation returns to fast-path `Unlimited` (`activePolicies: 0`), the composer usage pill disappears, and `/admin/platform/quotas` renders the honest `local` empty state (*no active limits — add optional guardrail*). |

## Related cases

- [S-348](./S-348-local-install-and-component-selection.md) — Clean local install with zero mandatory configuration and optional OpenAI key.
- [S-479](./S-479-unified-actor-logs-and-audit-trail.md) — Unified transactional platform audit log (`origin: "platform"`).
- [S-483](./S-483-financial-ledger-precision-and-llm-embeddings-accounting.md) — `bigint` `femto_usd` ledger, 3-commit dispatch fence, 7-state machine, and streaming settlement.
- [S-486](./S-486-alerts-hysteresis-and-studio-cli-ux.md) — Alert outbox, hysteresis, Studio Hub & Spokes UX, and CLI parity.
