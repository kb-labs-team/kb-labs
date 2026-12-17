---
id: S-361
title: Workflow — Follow and control a run from Activity
persona: solo-developer
area: workflow
priority: P1
status: planned
release: true
modes: [local]
surfaces: [cli, api, studio]
---

## User value

I can follow a workflow, intervene and inspect its results without losing
the original attempt or repeating a step that already ran.

## Prerequisites

Select Workflow and Studio. Register two projects. Use a manual workflow
with a slow first step, an approval and a final step that writes a marker.
Use a failing workflow that is safe to rerun and an editable schedule.

## Steps

| # | Action | Expected |
|---|---|---|
| S-361.1 | Start the manual run and inspect Live during the first step, at approval and after accepting. Open the run and its steps. | One root shows actual finished and total steps, current work or waiting state, and final outcome. Step activities link to their matching steps. Approval appears once. No running step remains after completion. |
| S-361.2 | Pause the slow run through Activity. Wait for the in-flight step to settle. Refresh, resume and finish. | Pause takes effect at a safe execution boundary. No next step starts while paused. Resume continues once, without replaying completed work. Actions reflect actual state. |
| S-361.3 | Cancel a run from Activity while waiting for approval. Attempt a late approval. Repeat cancellation during a running step. | Workflow and Activity agree on cancellation. No pending decision or running step remains. The final marker is absent. A late reply cannot resume the run. |
| S-361.4 | Retry a known failed run through Activity twice with the same request key. Open the new attempt and the original. Then inspect a run interrupted with an unknown external outcome. | Exactly one new workflow run and one linked activity are created for the known failure. Each link opens its own run. The interrupted run offers no Activity Retry and explains that the external system must be inspected before an explicit CLI rerun. |
| S-361.5 | Disable and enable an editable schedule. Repeat an unchanged write and attempt a denied edit. Inspect History in both projects. | Each effective change publishes one event with the schedule name and action in the owning project. Unchanged and rejected operations publish nothing. No secrets or input values appear. |
| S-361.6 | Restart the owner with a pending command and poll again. Submit an unsupported or stale action and attempt to control a run in the other project. | Accepted commands reconcile with real execution, without duplicate attempts. Unsupported, stale and cross-project commands cannot change the run. A failed delivery never appears as a successful intervention. |
| S-361.7 | From a workflow step open the activity of a publishing plugin with a registered session reference. Follow the session link and return. Repeat with an unavailable destination. | The correct project and session open through the generic reference contract. Returning preserves the run context. An unavailable link is explicit and the step remains inspectable. |
