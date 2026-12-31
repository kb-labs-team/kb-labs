---
id: S-355
title: Activity — Resolve requests once across surfaces
persona: solo-developer
area: platform-core
priority: P1
status: planned
release: true
modes: [local, secured]
surfaces: [studio, api, cli, agent]
---

## User value

As a developer I want to respond from any authorized client and verify the actual outcome.

## Prerequisites

Use a local workflow paused for approval and a test publisher requesting text input. Select Workflow, Studio and MCP for the combined run. Use a harmless test action with a visible invocation counter.

These are release acceptance criteria for [Activity v1](../../architecture/activity-protocol.md).

## Steps

| # | Action | Expected |
|---|---|---|
| S-355.1 | Open the approval in Studio and query the inbox through CLI and MCP. | All clients show the same request ID, owning work, decision, permitted choices and expiry. The test action has not run. |
| S-355.2 | Approve in Studio and concurrently reject the same request from the CLI. Retry the winning response with its original key. | Only one decision is accepted. The loser sees the resolved state. The retry returns the original receipt. The action runs at most once and only for approval. Acceptance alone never reports completion of the work. |
| S-355.3 | Submit empty input through MCP to the required text request, then supply a valid answer via MCP. Inspect the work through CLI. | Validation leaves the request open with a corrective hint. The owner receives the accepted answer once. The request leaves the pending list and the owner's next update is visible. |
| S-355.4 | Let a second request expire before replying. Try another after its owner becomes unavailable. | Expired requests cannot be answered. Unavailable actions explain the problem. No side effect or fabricated success appears. |
| S-355.5 | In secured mode use a read-only identity to inspect and attempt to answer a restricted approval through the API and MCP. | Neither client exposes a usable approval action. Direct submission is denied and the request stays open. Audit attributes the MCP call to the authenticated identity without storing answer contents. |
| S-355.6 | Interrupt delivery after the test owner performs the approved action but before it acknowledges receipt. Restart and inspect the decision, then reconcile using the owner’s execution record. | One acceptance receipt survives. The outcome is marked uncertain until confirmed. The invocation counter remains one before and after reconciliation. |
| S-355.7 | Have a producing plugin create a child activity under an orchestrator activity and open an `operatorOnly` interaction with a bounded `surface` descriptor (`schema: "kb.studio-surface/1"`, `provider: "plugin"`, `ownerId === pluginId`). Attempt to open interactions with a foreign `ownerId`, a cyclic/deep (`> 8`)/oversized (`> 64 KB`) descriptor, or prototype keys. Inspect `activity.snapshot`, `activity.changes`, and `activity.read` (while open+authorized, while unauthorized, and after acceptance/expiry). | `ActivityHost` and `ActivityService` reject foreign-producer descriptors and malformed/cyclic/oversized/deep/prototype-bearing descriptors before idempotency hashing. General listings (`activity.snapshot`, `activity.children`, `activity.changes`) omit `surface` completely; `activity.read` returns `surface` only while `status === 'open'` and `interactionAction.enabled === true`. Studio Activity Inspector enforces both gates (`record.status === 'open' && interactionAction?.enabled === true` and runtime-validated `StudioSurfaceDescriptor`) before mounting `<UISurfaceSlot placement="inspector" />` above `<InteractionForm />`, unmounts immediately on expiry/acceptance/permission loss, and acceptance alone never fabricates completion of the owner's verification. |
