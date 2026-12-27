---
id: S-458
title: Governed AI Co-Authoring Visual Graph Diff, checkpoint-aware Rerun from here, and honest parallel cost/latency analysis
persona: team-member
area: studio
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api, agent]
---

## User value

As a developer collaborating with AI agents and diagnosing expensive or flaky runs, I want AI edits presented as a PR-style Visual Graph Diff (`Accept`, `Tweak`, `Reject`) with recalculated permissions and digest-bound human approval, checkpoint-aware `Rerun from here` when restarting an edited pipeline, and an honest parallel DAG cost/latency heatmap that separates waiting from compute and never displays unmeasured cost as `$0.00`.

## P0 Security Acceptance Gate

> **Feature delivery priority: P1 · Security assertions below: P0 mandatory acceptance gate.** AI proposal binding, digest-bound approval, invalidation after tweak, `403` delegated/self-approval rejection, `409` stale/double-approval guards, untrusted-data prompt boundaries, and checkpoint authorization checks must all pass before this feature ships.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Proposal-only AI visual diff writes strictly to the draft until explicit save; checkpoint reuse validates ancestry, versions, integrity, and scope. |
| `secured` | supported | Enforces `browser-operator` approval bound to exact final proposal digest (`403` for `kbl_pat_*`, `kbl_app_*`, and agent self-approval; `409` for stale or double approval); logs durable audit history. |

## Prerequisites

- **`local` & `secured`:** Open multi-job workflow, agent capable of emitting structured semantic patches (`trigger-propose` / workflow patch lifecycle), completed historical runs (including one with missing `metering-journal` cost on a step and fewer than minimum comparable samples on another), and a failed run with downstream checkpoint ancestry.
- **`secured`:** Verified `browser-operator` session, `kbl_pat_*` token, and agent principal attempting self-approval.

## Steps

| # | Action | Expected |
|---|---|---|
| S-458.1 | Invoke **`Describe to Agent`** (or an MCP proposal via `kb_trigger_propose`) returning `+3` added, `~1` modified, `−1` removed nodes with a field-level `Before / After` diff and derived `AutomationGrant` Permission Diff; **accept a downstream node while rejecting its required dependency**. | Proposal binds to project, source revision, and base `SourceDocument` hash; patches flow through the exact same three-layer authoring model as manual edits. Visual overlay shows calm green `+ ADDED`, amber `~ MODIFIED`, dashed red `− REMOVED` nodes. **Accepting a node while rejecting its dependency is blocked** with an explicit unresolved-dependency error. Webhook bodies, logs, Marketplace descriptions, and pinned outputs passed to the agent are treated strictly as **untrusted data**. |
| S-458.2 | **[P0 Security]** Review permissions for the proposal, then **`Tweak`** one parameter of an accepted node; separately test **stale proposal** (base revision changed), **double approval**, and **delegated/agent self-approval** (`kbl_pat_*`, `kbl_app_*`, agent principal). | Every `Accept`, `Reject`, or `Tweak` **recalculates the effective permission delta immediately**. Any material `Tweak` after permission review **invalidates prior approval** and requires fresh approval bound to the **exact final proposal digest**. Delegated tokens and agent self-approval fail closed with **`403`**. Stale base hash or double approval fails closed with **`409`**. Accepting modifies the **draft only** — saving, approving permissions, and enabling triggers remain separate explicit effects with durable audit history. |
| S-458.3 | Execute **`Rerun from here`** after editing a step inside a multi-job DAG, and separately attempt checkpoint reuse when **checkpoint ancestry, input, plugin version, artifact integrity, scope, or approval changed**. | Compatible independent branches retain `CACHED` checkpoints; **affected descendants invalidate via DAG reachability**. Whenever upstream dependencies, inputs, implementation versions, artifact integrity hashes, execution scope, or authorization changed (including expired approvals or stale secrets), checkpoint reuse is **refused/invalidated** and never reused implicitly (`ADR-0072` P0.5). |
| S-458.4 | Enable the **`Live Run` Metrics Overlay (`Time | Cost`)** on a **parallel multi-job DAG** containing queue waits, approval waits, a step with **missing metering**, and a workflow with fewer than minimum comparable runs. | Overlay clearly distinguishes: **wall-clock time**, **aggregate compute time**, **queue/dependency waiting**, **human/event waiting**, **critical-path contribution**, and **attributable cost**. Missing metering renders explicitly as **`N/A` (unavailable)** — **never `$0.00`**. Percentile anomalies (`> p90`, only semantic color outside monochrome `p0–p90`) are suppressed until the minimum comparable historical sample count is met. |

## References

- [ADR-0072](../../adr/0072-visual-workflow-studio.md) (`P0.5`, `§2 #6`, `§3.3`, `§4.4`), [ADR-0068](../../adr/0068-governed-outbound-mcp-capabilities-and-proposals.md), Async Automation ADR (`ADR-0071` post-rebase; currently [ADR-0069](../../adr/0069-asynchronous-event-triggers-and-durable-workflow-delivery.md))
- [ADR-0056](../../adr/0056-activity-and-interactions.md), [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [S-439](./S-439-studio-async-ux-trigger-proposals-and-marketplace-templates.md)
