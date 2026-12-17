---
id: S-354
title: Activity — Inspect current work and history in Studio
persona: solo-developer
area: platform-core
priority: P1
status: planned
release: true
modes: [local]
surfaces: [studio, cli, agent]
---

## User value

As a developer I want one place to inspect ongoing work, past outcomes and requests for me.

## Prerequisites

Select Studio and MCP. For the last step also select Workflow. Use a project with ten child activities, a pending request and a test publisher with no Studio extension. Use synthetic delivery data only.

These are release acceptance criteria for [Activity v1](../../architecture/activity-protocol.md).

## Steps

| # | Action | Expected |
|---|---|---|
| S-354.1 | Publish an independent event “Cron schedule changed” and a “Telegram campaign” activity with 12 failed deliveries and a report reference. Open Activity in Studio. | The event appears once in history without an invented run. The activity shows its outcome, delivery counts and report link using standard controls. |
| S-354.2 | Open Live, expand the ten children and inspect one while another publishes a progress update. | Each child shows its own task, state, last update and available progress. The inspector stays on the selected child. Unknown totals show no invented percentage. |
| S-354.3 | Open the pending request from For you, mark its notification read and return to Activity. | The unresolved request still appears once. Reading a notification changes neither the work nor the request. |
| S-354.4 | Filter History by source, time and outcome. Open the campaign report, return, then disable its publisher and reopen history. | The accessible report opens before removal. History retains the summary and filters on return. Unavailable actions have an explanation and no broken navigation. |
| S-354.5 | While inspecting a child switch to another project, then return. | The inspector and previous rows clear on switch. Late updates from the first project stay hidden. Returning reloads the authorized tree. |
| S-354.6 | Close Studio and query campaign history and the standalone event via CLI and MCP for the same project and time window. | Both clients return the same visible event and campaign IDs, outcome, counts and authorized report reference. |
| S-354.7 | Run a workflow step through the execution host with a test command that publishes a child and a session reference, pauses, then fails. Open the child from the step before resuming it and revisit it after failure. | The live child appears once under the owning step. The authorized reference opens the correct session and the parent link returns to the step. The failed child and its link remain visible after reload. A similarly named field in arbitrary command output creates no link. |
| S-354.8 | Open an authorized external report from the bell and Activity details. Cancel, dismiss with Escape, then confirm. Try a reference with embedded credentials, an unsafe scheme and one without access. | Before leaving Studio the dialog highlights the normalized destination host and shows the full canonical HTTP or HTTPS URL. Only explicit confirmation opens that exact URL. Cancellation, dismissal and switching projects discard the destination. Unavailable or unsafe references never offer navigation. Authorized same-origin links still open directly. |
