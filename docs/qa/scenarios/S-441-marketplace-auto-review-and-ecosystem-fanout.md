---
id: S-441
title: Marketplace automated plugin review, CAS promotion, and multi-project fan-out
persona: platform-operator
area: marketplace
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [api, studio, cli, agent]
---

## User value

As a platform operator running a Marketplace, I want every newly published plugin version in the `candidate` channel to durably emit `marketplace.package.published`, trigger isolated review and compatibility workflows across authorized subscribing projects under their own `AutomationGrant`s, promote passing packages to `stable` via CAS without risking downgrade races, and enforce live grant revocation after long pauses.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Verifies outbox emission, multi-project fan-out, CAS promotion race, immutable `integrity` review, grant revocation on resume (controlled clock), and `dead_letter` replay. |
| `secured` | supported | Adds cross-project private package isolation, `kb-sandbox-runner` isolation, verified `browser-operator` approvals, and `@kb-labs/preview` UI extension tunneling. |

## Prerequisites

- **`local`:** Local Marketplace Registry with outbox/journal emission, `candidate → stable` CAS promotion, and three local projects (A, B, C).
- **`secured`:** Same plus private package RBAC separating Projects A and B (authorized) from Project C (unauthorized), `kb-sandbox-runner`, `@kb-labs/preview`, and verified `browser-operator`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-441.1 | Publish a plugin version to the `candidate` channel through `registry-service`, injecting a process restart between version persistence and event dispatch, then re-deliver the same event. | After restart, the outbox/inbox delivers `marketplace.package.published` (`name`, `version`, `integrity`, `channel: "candidate"`) at least once; re-delivery spawns zero duplicate runs per subscription. |
| S-441.2 | Observe fan-out for a private package across Projects A and B (authorized) and Project C (unauthorized), then query the `correlationId` rollup as Project C's reader. | Projects A and B receive independent runs sharing `correlationId` under their own `AutomationGrant`s (publisher rights never leak). Project C receives zero deliveries, zero metadata, and the rollup excludes unauthorized projects and their costs. |
| S-441.3 | Execute Project A's review workflow in isolated `kb-sandbox-runner` against a passing package and a failing package (checking tarball integrity, permission diff, AST scan, real `kb marketplace install` + smoke, and `@kb-labs/preview` for UI extensions) targeting the exact event `integrity`. | Report and preview link attach as `showInSummary` artifacts. Passing review promotes `candidate → stable`; failing review blocks promotion with structured finding codes. |
| S-441.4 | Start review for `v1`, publish and promote `v2` to `stable` while `v1` review is in flight, then let `v1`'s review finish and attempt promotion using its original `expectedChannelRevision`. | `v1`'s promotion fails CAS as stale and NEVER downgrades `stable` from `v2` to `v1`; the stale outcome is recorded cleanly on the run and in Activity. |
| S-441.5 | Pause Project B's workflow at `builtin:approval`, advance a controlled clock past `24h`, restart the workflow daemon, revoke Project B's `AutomationGrant`, and click approve. | Resumption revalidates live `AutomationGrant` and `policyRevision`, fails closed with `KB_AUTH_FORBIDDEN`, and executes zero side effects with revoked permissions. |
| S-441.6 | Force a subscription delivery into `dead_letter`, fix the underlying config error, and trigger audited `replay` from Studio or API. | Replay creates one traceable attempt for the failed subscription without disturbing or duplicating already-admitted runs on sibling subscriptions. |

## References

- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md), [ADR-0064](../../adr/0064-distributed-execution-plane-and-project-nodes.md)
- [S-424](./S-424-preview-plugin-and-isolated-domain-tunnel.md), [S-447](./S-447-durable-delivery-recovery-dead-letter-and-replay.md)
