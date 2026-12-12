---
id: S-008
title: Workflow — Cancel an active run
persona: solo-developer
area: workflow
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [cli]
---

## Goal

A user cancels an active workflow run and verifies its terminal state.

## Prerequisites

- [ ] Host running; current directory is a registered project with workflow commands available.
- [ ] A workflow named `long-task` runs an active shell step on the local executor. The step reports its shell and child process IDs, then waits on a test gate.
- [ ] In secured mode, an authenticated gateway session is available.

## Steps

| # | Action | Expected |
|---|---|---|
| S-008.1 | Run `kb workflow run --workflow-id=long-task`; copy the returned run ID | CLI returns the run ID, and the step reports both process IDs while the run is `running`. If the local executor fails to register the shell process, the step reports the error after stopping the shell and its children. |
| S-008.2 | Run `kb workflow runs cancel <run-id>` using that ID | CLI confirms the cancellation request for that run ID after the step’s shell and child processes have stopped. For nested runs, confirmation also waits for local shell shutdown throughout the persisted child-run tree. |
| S-008.3 | Poll `kb workflow runs view <run-id> --json=status` for up to 30 seconds | JSON reports status `cancelled`. |
| S-008.4 | Run `kb workflow runs cancel <run-id>` again after cancellation | CLI reports that the run is already finished and exits non-zero; the stored status remains `cancelled`. If a run finishes successfully or fails while its cancellation request is being processed, the CLI reports a cancellation conflict and exits non-zero. |
| S-008.5 | Run a workflow whose `builtin:shell` step prints output and exits immediately while the local executor registers its process identity | The executor persists the shell process identity before the command starts. The step retains its output and completes successfully; a fast exit does not become an identity-capture failure. If identity registration fails, the command never starts and the executor stops the shell process group before reporting the error. |
| S-008.6 | Delay persistence of a local shell identity, cancel the run using its full run ID, then allow storage to complete | The cancellation request stops the shell process group before waiting on storage, and the command never starts. The request remains pending until storage allows the run’s terminal state to be saved; only then does the CLI/API confirm `cancelled`. If terminal state cannot be persisted, it does not report cancellation as complete. |
| S-008.7 | Cancel a run while a local shell step is active, then inspect it with `kb workflow runs view <run-id> --json=all` | After the shell process tree has stopped and cancellation is confirmed, the run, active job, and active step all have terminal status `cancelled` and a `finishedAt` value. No step remains `running`. |
