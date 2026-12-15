---
id: S-021
title: Studio — Inspect workflow runs for the selected project
persona: solo-developer
area: studio
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio]
---

## Goal

A Studio user checks the result of a project run, then follows a step into its execution details, artifacts or logs without switching roles or projects.

## Prerequisites

- [ ] Host running with Studio available and a registered project selected.
- [ ] The project has one successful and one failed workflow run with step output.
- [ ] The inspection fixtures include a multi-step run with distinct captured outputs and no declared artifacts, a run with JSON artifacts and an unavailable source, a running step and a pending approval.
- [ ] In secured mode, the user is logged in and authorized to view the project.
- [ ] A manual workflow with at least three sequential steps emits output between short delays. In the workspace, use [studio-progress-demo](../../../.kb/workflows/studio-progress-demo.yaml) for four steps with a four-second pause in each.

## Steps

| # | Action | Expected |
|---|---|---|
| S-021.1 | Select Project A in Studio's shared sidebar project selector, then open **Workflows → Runs** | The page follows the sidebar's active project; it has no independent Workflow project selector. The runs table shows only runs belonging to Project A and includes each run ID, workflow ID, status, and start time. |
| S-021.2 | Open the successful run, then the failed run. Inspect **Details** on each. | The header shows the exact terminal status (`success` or `failed`). Details identifies the workflow and the full selected run ID. |
| S-021.3 | Open the successful run's step logs | The completed step's captured output is visible. |
| S-021.4 | Open the failed run's step logs | The failed step is identified and its error message is visible. |
| S-021.5 | Select Project B, which has no runs, in Studio's shared sidebar project selector | The Runs view follows Project B, shows its empty state, and does not show either run from Project A. No Workflow page keeps a separate active project choice. |
| S-021.6 | Open a successful run whose step declares JSON artifacts sourced from `steps.<step-id>.outputs` and `steps.<step-id>.outputs.<field>` | The completed step shows both artifact labels, its complete outputs object, and the selected field's JSON value. |
| S-021.7 | Open a run detail in Project A, then select Project B when B contains the same run ID with different fixture data; repeat with a run ID absent from B | The detail follows the shared selector: it shows only B's run data, or B's not-found state. A's cached detail, pending action, approval state, or live event is not applied to B. |
| S-021.8 | Open the successful multi-step run without declared artifacts. In **Overview**, select two completed steps in turn and narrow the window. Open **Artifacts**. | The header identifies the run, its status and recorded timing. The step sequence marks the selection and the result shows the corresponding captured output. Both remain reachable on a narrow screen. Missing metrics produce no empty metrics panel. The empty artifact message, explanation and View run logs action are visibly spaced. Each captured output label sits above its JSON with a clear gap. |
| S-021.9 | From the same run open **Execution**. In **Pipeline**, inspect a job and its step output. Switch to **Graph**, select a step, zoom and fit the graph. Open **Logs**, then return to **Overview**. | All views keep the same project and run. Pipeline exposes step status and captured logs. The graph shows the execution structure without inventing job dependencies. Selecting a node reveals its step details. Logs provides the run's technical output. All views are available without changing roles. |
| S-021.10 | Open **Artifacts** on a run with two declared JSON results and an unavailable source. Preview and download a valid result. Then inspect the run without declarations. | Each result identifies its originating step. The preview and downloaded JSON match the selected value. A missing source is identified separately and leaves other results accessible. With no declarations, the user can still find the captured step output without mistaking it for a published artifact. |
| S-021.11 | Inspect a running step, a step awaiting approval and a failed run in **Overview**. Leave the approval undecided. | The active step is identifiable as execution progresses. A pending decision exposes the relevant step and review action without submitting it. The failed run foregrounds the failed step, its reported reason and access to the run's logs. |
| S-021.12 | In **Execution → Graph**, activate a step and dismiss its details with the close button. Reopen the same step and press Escape. Open another step and click the backdrop. Return focus to the graph and zoom. | Each dismissal leaves the graph usable. The panel stays closed through focus restoration and zoom until the user deliberately activates a node by click or keyboard. Reopening a node shows only that step's details. |
| S-021.13 | Open **Overview** while the delayed run is queued. Watch two step transitions and completion without refreshing. | Studio identifies preparation, then follows the active step and displays elapsed time and completed steps against the known total. Progress reflects actual execution. Until output arrives, the step shows a short waiting message. Only actual step data appears as captured output. The header and step list stay mounted across updates. Completion shows the final status, duration and captured output without manual refresh. A failed or cancelled run never appears as a successful completion. |
| S-021.14 | During a delayed run, select a completed step while another step runs. Wait for the next step to start, then resume following the active step. Switch to **Execution** and wait for an update. | The selected output stays readable while the current step and count advance. The user can resume following execution. Updates keep the chosen tab and run context. No new run is submitted. |
| S-021.15 | Open a running workflow, inspect **Details**, close it and revisit the finished run. | The compact header shows the workflow name once, status, elapsed time or final duration and the active step with progress while running. Cancellation remains reachable while allowed. Details exposes the full run ID and copy action, recorded time, available workflow version, origin and diagnostic links. A failed run keeps its log shortcut visible. Opening details does not reset the current view or selection. |
