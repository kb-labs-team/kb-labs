---
id: S-452
title: Typed dataflow, sanitized Pin Data contract, expression namespaces, and schema-drift warnings
persona: team-member
area: studio
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a workflow author wiring event payloads and step outputs, I want to inspect real webhook deliveries or step outputs safely as `Pin Data`, click fields to build typed conditions and `${{ ... }}` chips, and rely on static validation that keeps `trigger.data.*`, `inputs.*`, and `context.*` strictly distinct — without ever exposing secrets or PII to browsers, Git, Marketplace exports, logs, or AI context.

## P0 Security Acceptance Gate

> **Feature delivery priority: P1 · Security assertions below: P0 mandatory acceptance gate.** This feature must not ship unless every redaction, authorization, isolation, expiry, revocation, and exposure assertion passes in both `local` and `secured` modes.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Uses the dedicated sanitized sample contract (not raw unredacted payloads); local sample persistence is encrypted at rest with TTL enforcement and mandatory server-side sanitization. |
| `secured` | supported | Enforces explicit sample-source authorization (distinct from generic `connections:read`), tenant/project/owner scoping, private-by-default sharing with separate share permission, immediate revocation rechecks, and strict fail-closed redaction before any HTTP response. |

## Prerequisites

- **`local` & `secured`:** Event trigger with `inputMap` (e.g., `event.data.repository.full_name` → `inputs.repo`) bound to a `Connection` having: (a) a recorded delivery containing nested objects, arrays, free text with embedded tokens (`ghp_*`, `sk-*`, `kbl_*`, `Bearer *`), webhook signature headers, and PII (`email`, `phone`, `ip`); (b) a second connection with `0` deliveries; and (c) a step whose output contains synthetic secrets/PII.
- **`secured`:** Two separate projects (`Project A`, `Project B`), a second member without sharing permission, and a user whose role/connection access can be revoked mid-session.

## Steps

| # | Action | Expected |
|---|---|---|
| S-452.1 | **[P0 Security]** Click **`Use latest real delivery`** on the event trigger (and separately pin a **step output**) containing secrets and PII inside headers, nested arrays, and free text. Inspect both DOM and raw HTTP network response. | Server executes the dedicated sanitized sample pipeline **before** responding (schema allow-list, mandatory PII policy, secret detection across nested keys/arrays/free text). Sensitive values are replaced by typed sentinels (`[REDACTED · secret]`, `[REDACTED · pii]`) retaining original type metadata and excluded from executable values. Zero plaintext secrets or PII appear in HTTP JSON, DOM, browser persistence, logs, or telemetry. Oversized payloads (`> 256 KB`, depth `> 12`, or bounded field/parse limits) truncate cleanly with `Sample truncated`. |
| S-452.2 | In the clickable field tree, add `workflow_run.conclusion` as a filter condition and insert `repository.full_name` as a variable chip; also click an **array path** (`commits[0].id`) and verify namespace separation with `inputMap`. | Inserts `${{ trigger.data.repository.full_name }}` and `${{ trigger.data.commits[0].id }}` (prompting honestly if wildcard array matching is unsupported in `match`). **`trigger.data.*`** strictly resolves immutable original event data, **`inputs.*`** resolves mapped workflow inputs (`inputs.repo`), and **`context.*`** resolves runtime/restart context — no blind `trigger.payload` alias masks mismatches (`ADR-0072` P0.1). |
| S-452.3 | Open a trigger whose `Connection` has **`0` deliveries** (or where safe extraction is impossible / body is non-JSON). | UI falls back to bundled provider fixtures (`GitHub`, `ArgoCD`, `Sentry`, `Ops`, `Marketplace`) clearly labeled **`Fixture sample`**. Observed sample fields do **not** promote undeclared plugin outputs into guaranteed schemas. |
| S-452.4 | **[P0 Security]** Verify **cross-project access**, **private-by-default sharing**, **revoked access**, **TTL expiry**, and **immediate deletion (`Unpin`)** on persisted samples. | Default retention is **session**; explicit `24h` or `7d` persistence stays encrypted at rest, scoped to tenant/project/owner/source, and **private by default**. Sharing within a project requires a separate permission and explicit action. Cross-project reads fail closed (`403`/`404`); revoking role, membership, or connection access invalidates reads immediately; TTL expiry is enforced on **every read** with physical cleanup; clicking **`Unpin`** deletes the sample immediately while leaving existing chips intact with `No preview`. |
| S-452.5 | **[P0 Security]** Update the event/plugin contract fingerprint (plugin version or `WorkflowInputFieldSchema`) and verify **schema drift / stale pin**, missing field warnings, and **exposure boundaries** (Git YAML, Marketplace export, AI context). | Card displays amber **`Pin stale`** with exact field delta (`+2 added, 1 removed`) and actions (`Refresh from latest delivery`, `Replace with fixture`, `Keep`). Expressions referencing missing sample fields stay editable with non-blocking amber warning (`Not present in pinned sample`); orphan/unknown `stepId` or `jobId` references fail statically in red. Samples are strictly **excluded** from Git YAML, Marketplace / `TriggerTemplate` exports, logs, telemetry, browser storage, and default AI prompt context. |
| S-452.6 | Attempt inserting or evaluating a legacy `${{ trigger.payload.foo }}` expression (from pre-migration YAML). | Static validator flags `trigger.payload.*` as invalid/deprecated requiring explicit migration to `trigger.data.*`, `inputs.*`, or `context.*` — never silently remapped through a blind runtime alias. |
| S-452.7 | Pin a real plugin event delivery containing nested PII and secret markers, wire safe fields into expressions, and inspect YAML, Marketplace export, telemetry, browser storage, and default AI prompt context. | The sanitized sample preserves safe field types while stripping secrets/PII. `trigger.data.*` and `inputs.*` stay strictly separated, and zero secrets leak into YAML, Marketplace exports, telemetry, browser storage, or default AI context. |
| S-452.8 | Upgrade the producer plugin after pinning a sample; compare a backward-compatible field addition against a breaking change affecting an active mapping. | Stale-pin warnings remain visually distinct from the blocking **Schema Diff Gate**. A field absent from the sample alone does **not** block or invalidate an otherwise valid runtime execution. |

## References

- [ADR-0072](../../adr/0072-visual-workflow-studio.md) (`P0.1`, `§2 #1 & #4`, `§3.1`), Async Automation ADR (`ADR-0071` post-rebase; currently [ADR-0069](../../adr/0069-asynchronous-event-triggers-and-durable-workflow-delivery.md))
- [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [S-437](./S-437-trigger-and-connection-lifecycle-and-yaml-import.md), [S-439](./S-439-studio-async-ux-trigger-proposals-and-marketplace-templates.md)
