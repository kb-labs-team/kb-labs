---
id: S-351
title: Workflow — run with inputs locally
persona: solo-developer
area: workflow
priority: P0
status: planned
release: true
modes: [local]
surfaces: [cli]
doc_targets: [use/index, use/workflows, build/first-workflow, services/workflow/README.md, services/workflow/studio/README.md]
---

## Goal

A local developer starts a workflow with an input and confirms that the job
received it. This case applies when Workflow was selected during installation.

## Prerequisites

- [ ] A registered project and a running local platform with Workflow selected.
- [ ] The installed `journey-hello` fixture declares a `message` input and a step that outputs it.

## Steps

| # | Action | Expected |
|---|---|---|
| S-351.1 | Run `kb workflow run --workflow-id=journey-hello --input='{"message":"hello"}'` | CLI returns the created run ID. |
| S-351.2 | Run `kb workflow runs view <runId>` using the returned ID | The run reaches a terminal status and reports the submitted input. |
| S-351.3 | Run `kb workflow runs logs <runId>` using the returned ID | The step output contains `hello`, confirming the job received the input. |

## Related cases

[S-007](S-007-workflow-run-with-inputs.md) retains the broader mode and health
checks outside the Release 1 gate. [S-002](S-002-solo-first-workflow.md) covers
the first local workflow from creation through a successful result.
