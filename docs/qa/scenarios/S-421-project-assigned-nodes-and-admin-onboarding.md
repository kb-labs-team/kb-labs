---
id: S-421
title: Project-assigned execution nodes and admin onboarding
persona: platform-admin
area: execution
priority: P1
status: active
release: false
modes: [secured]
surfaces: [cli, studio, api]
---

## User value

As a platform administrator, I want to enroll outbound-connected `kb-node` workers, assign them to specific projects based on their hardware passport, monitor pool health, and drain nodes safely so each project runs on matching compute without opening inbound firewall ports or leaking enrollment tokens into LLM chats.

## Prerequisites

- [ ] A secured KB Labs Control Plane with `Administration → Nodes` enabled and an active administrator session.

## Steps

| # | Action | Expected |
|---|---|---|
| S-421.1 | Open `Administration → Nodes`, copy the `$KB_ENROLL_TOKEN` environment snippet and `Copy prompt for Agent` instructions, and enroll a fresh Linux node | The prompt references `$KB_ENROLL_TOKEN` without embedding raw secret material; once connected via outbound WSS, the node appears `online` with its hardware passport (`cpu`, `ram`, `disk`, `gpu`, runtime engine). |
| S-421.2 | Assign a GPU node to an ML project and a lightweight node to a React project | Interactive runs and workflows for each project claim pull-leases only from nodes assigned to that project, fenced by a monotonic `epoch` token. |
| S-421.3 | Trigger `Drain` on an active node holding an interactive project workspace | The node stops accepting new leases, uploads the latest confirmed workspace revision to S3, and fails over subsequent turns to another assigned node for the project. |
| S-421.4 | Open `Administration → Nodes`, click `Logs` on a connected node, and dispatch a project execution to it | The node logs drawer displays closed-schema `kb-host-agent` lifecycle events (not host OS `journald` dumps) and correlated execution logs stamped with server-attributed `nodeId`, `executionId`, and origin badges (`Agent`, `Execution`, `Gateway`). |
| S-421.5 | Complete a remote pull-lease execution while the target project's `kb-project-runtime` is idle/stopped | Execution and lifecycle logs commit durably to the shared platform log store without waking `kb-project-runtime`, and appear in `Observability → Logs` (`/observability/logs?projectId=<id>&nodeId=<hostId>`) once opened as well as in local CLI `kb logs query --node-id <hostId>`. |
| S-421.6 | Open node logs for a shared-pool (`projectIds: []`) node and a multi-project node | The platform logs drawer stays functional with no active project selected and shows an explicit accessible-project selector (`Open project logs`) instead of silently linking to an unrelated active project. |
| S-421.7 | Drain and fail over an active lease so `epoch` advances, or run a direct WS dispatch execution | Execution log ingest validates the server-owned attempt proof (`(hostId, executionId, leaseId, epoch)` for pull-lease or `(hostId, executionId, dispatchAttemptId)` for WS dispatch); stale-epoch entries from the superseded attempt are rejected and attempts remain distinguishable. |
| S-421.8 | Disconnect and reconnect a node while buffered log batches retry | Offline history stays readable while disconnected, durable commit ACK plus length-prefixed `(tenantId, nodeId, clientEventId)` deduplication prevents duplicate entries without blocking sibling batch records, and live SSE resumes from monotonic `commitSeq` (`Last-Event-ID`). |
| S-421.9 | Attempt cross-project or cross-tenant log spoofing and unauthorized log reads | Unverified project/attempt ingest is rejected; all read surfaces (`query`, `search`, `getById`, `related`, `stats`, `summarize`, `SSE`) enforce `ScopedLogReader` and `ADR-0063` project/plugin RBAC (`projects:read` + `plugin:<pluginId>:access`) before search and aggregation so redacted execution messages cannot be probed through search oracles. |
