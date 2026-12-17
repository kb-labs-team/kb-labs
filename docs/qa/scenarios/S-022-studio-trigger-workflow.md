---
id: S-022
title: Studio — Trigger a workflow with declared inputs
persona: solo-developer
area: studio
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio]
---

## Goal

A project user starts an enabled workflow from Studio, supplies its required inputs, and finds the resulting run in project history.

## Prerequisites

- [ ] Host running, registered project selected, and Studio access available.
- [ ] The project has an enabled manual workflow `greet` with required string input `name`.
- [ ] In secured mode, the user is logged in and authorized to run workflows in the selected project.

## Steps

| # | Action | Expected |
|---|---|---|
| S-022.1 | Open **Workflows → Definitions**, select `greet`, and choose **Run** | The run form identifies required input `name` and marks it required. |
| S-022.2 | Submit `name` with value `Ada` from Studio at the configured Gateway address | The Gateway routes the same-origin request to the selected project runtime, including when the Gateway uses a custom port; Studio opens the new run within 30 seconds. The initial status is visible and the URL identifies the run. |
| S-022.3 | Open the created run from **Workflows → Runs**, inspect **Details**, then open **Logs**. | The run retains the same ID, workflow `greet` and submitted input `name: Ada`. Within 60 seconds its status is `success` and the step output contains `Ada`. |
| S-022.4 | Start `greet` again and submit the form with `name` empty | Studio keeps the form open, marks `name` as required, and does not create a run. |
| S-022.5 | POST a project-scoped workflow-run request through Gateway while the workflow service returns an unstructured HTTP 500 | Gateway responds with a catalogued `KB_RUNTIME_COMMAND_FAILED` envelope containing the workflow route and upstream status, with a recovery hint; it does not expose the upstream body or query values. |
| S-022.6 | Open **Run Workflow** from Runs or a definition, select a manual workflow and submit while its start request is delayed. Try submitting again before the response. | The form immediately marks the launch as pending and prevents duplicate submission. A single accepted request opens that project's run. While the initial detail loads, the workflow remains identifiable and Studio shows preparation without flashing a missing run, empty result or failure. |
| S-022.7 | Submit a valid form to a host that rejects the launch. Correct the inputs and retry. | The form stays open with the entered values and a visible failure reason. The launch action becomes available again. A successful retry opens only the newly accepted run. |
