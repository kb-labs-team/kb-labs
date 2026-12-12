---
id: S-029
title: S-029 — Workflow failure is visible and actionable
persona: solo-developer
area: workflow
priority: P0
status: active
release: true
modes: [local, secured]
surfaces: [cli]
---

## Goal

A local user can run a workflow, see that it failed, identify the failed step and useful error, and open its logs.

## Prerequisites

- [ ] Project workflow containing a shell step that exits non-zero.

## Steps

| # | Action | Expected |
|---|---|---|
| S-029.1 | Run the failing workflow using `kb workflow run --workflow-id=<project>/fails` | CLI returns a run ID. |
| S-029.2 | Run `kb workflow runs view <runId>` after the shell command exits non-zero | The persisted run reaches `failed` without a daemon restart; the step reports a catalogued or typed shell-command failure with its exit code and actionable hint, while command output remains available in the step logs. A configured retry policy that includes command failures treats the typed shell failure as a command failure. |
| S-029.3 | Run `kb workflow runs logs <runId>` | Output shows the failing command’s diagnostic context without a raw service stack trace. |
| S-029.4 | Run a workflow command step that returns a structured failure with diagnostics, then inspect it with `kb workflow runs view <runId> --json=all` | The failed step retains the failure code, hint, diagnostics, and any captured command outputs in persisted run detail. |
| S-029.5 | Run a shell command that is terminated by an operating-system signal before it returns an exit code, then inspect `kb workflow runs view <runId> --json=all` | The step and run are failed with a useful signal termination reason; an absent exit code is never treated as exit code 0 or a successful step. |
