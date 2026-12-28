---
id: S-442
title: Platform App event ingestion and ArgoCD/Ops incident remediation
persona: platform-operator
area: ops
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [api, studio, cli, agent]
---

## User value

As a platform operator running Kubernetes/ArgoCD or VPS services, I want scoped `Platform App` tokens (`kbl_app_*` using `events.publish`) and `@kb-labs/ops` to ingest incident events without spoofing system topics, collapse flapping alert storms deterministically, diagnose private clusters via `node-routed` `useMcp()`, wait for correlated `Healthy` without polling, and exit cleanly if the service self-heals first.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Exercises `POST /api/v1/events/emit` (`events.publish`), reserved-namespace blocking, storm collapsing counts, self-heal exit gate, and `builtin:wait-event` races against simulated events. |
| `secured` | supported | Requires verified `browser-operator` to manage `Platform App`; enforces `kbl_app_*` revocation, private-network `node-routed` MCP without relaxing Control-Plane SSRF rules, and zero personal MCP leakage. |

## Prerequisites

- **`local`:** Registered project with `Subscription` rules for both `concurrency.policy: "skip"` and `"cancel-in-progress"`, `AutomationGrant`, and local mock ArgoCD/Ops emitters.
- **`secured`:** Same plus verified `browser-operator` session, `kbl_pat_*` developer token, and an assigned `kb-node` able to reach a private ArgoCD/Kubernetes MCP server.

## Steps

| # | Action | Expected |
|---|---|---|
| S-442.1 | Create a `Platform App` (`app_<id>`, token `kbl_app_*`) with `events.publish: ['argocd.application.*', 'marketplace.*']`. Call `POST /api/v1/events/emit` with (a) `argocd.application.degraded`, (b) an unlisted topic `github.push`, (c) reserved system topic `marketplace.package.published` / `workflow.run.completed` / `metering.budget.threshold_reached`, and (d) after revoking the app. Also try mutating `Connection`, `Subscription`, or `AutomationGrant` using `kbl_app_*` or `kbl_pat_*`. | `(a)` returns HTTP `202` with server-assigned `source: "app:<appId>"` and persists to Durable Inbox. `(b)` and `(c)` fail closed with HTTP `403 KB_AUTH_FORBIDDEN` even with a wide allowlist. `(d)` immediately returns HTTP `401`. IAM/subscription mutation attempts by `kbl_app_*` or `kbl_pat_*` return HTTP `403`. |
| S-442.2 | Under `concurrency.policy: "skip"` and `cooldownMs: 300000`, emit 100 flapping `argocd.application.degraded` events within 60s for the same app. Separately, under `concurrency.policy: "cancel-in-progress"`, emit 2 rapid events while run #1 is executing. Also emit `ops.incident.opened` from `@kb-labs/ops` twice with the same `requestKey`. | `skip` test admits **exactly 1** run and marks **99** deliveries `suppressed`. `cancel-in-progress` test cancels run #1 and keeps run #2 active. Duplicate `ops.incident.opened` admits **exactly 1** run. |
| S-442.3 | Call approved read-only ArgoCD/K8s/log MCP tools via `node-routed` `useMcp()` bound to `(projectId, serverId, assignedNodeId)`; also attempt an unapproved tool, a call with a stale node lease epoch, a request to `169.254.169.254`, a direct Control-Plane private-IP request, and reading a `user`-scoped personal MCP connection. | Approved node-routed call returns diagnostics with no inbound cluster ports opened. Unapproved tool, stale lease epoch, cloud metadata, Control-Plane private-IP request, and personal MCP access all fail closed. |
| S-442.4 | Suspend at `builtin:wait-event` for `argocd.application.healthy` matching the target revision; restart the workflow daemon, send a stale-revision `Healthy` event and a same-correlation event from another project, then send the matching `Healthy` event. | Stale-revision and cross-project events are ignored. Daemon restart preserves the wait. Matching `Healthy` event resumes and closes the incident in Activity with Evidence Bundle and `metering-journal` cost. |
| S-442.5 | Trigger a `builtin:wait-event` race where a matching `Healthy` event arrives simultaneously with `timeoutMs` expiry. | Atomic state transition settles the wait into **exactly one** terminal outcome (`resumed` or `timed_out`, never both). |
| S-442.6 | Trigger a remediation run for an application that recovers to `Healthy` before the remediation action starts. | Workflow re-checks live state at its gate step and exits cleanly with `0` fix or revert PRs opened. |
| S-442.7 | Publish an event with the same `type` and payload from both a `Platform App` (`kbl_app_*`) and a real installed plugin. | Server provenance strictly distinguishes `source: "app:<id>"` from `source: "plugin:<id>"`. Subscriptions and `builtin:wait-event` cursors bound to the plugin cannot be satisfied by a `Platform App` emission. |
| S-442.8 | Attempt to spoof `source: "plugin:*"`, `tenantId`, `projectId`, or `EventLineage` fields in a `POST /api/v1/events/emit` payload, then send a valid `Platform App` emission. | Spoofed authority/lineage fields are rejected or dropped server-side; the valid app emission succeeds with server-assigned `app:<id>` provenance and zero deduplication collision against plugin sources. |

## References

- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md), [ADR-0064](../../adr/0064-distributed-execution-plane-and-project-nodes.md), [ADR-0068](../../adr/0068-governed-outbound-mcp-capabilities-and-proposals.md)
- [S-379](./S-379-ops-infrastructure-monitoring.md), [S-430](./S-430-user-scoped-personal-mcp-connections.md)
