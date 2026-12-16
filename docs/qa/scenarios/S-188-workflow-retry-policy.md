---
id: S-188
title: Workflow — retry a transient failure under a configured policy
persona: workflow-author
area: workflows
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [cli]
---

## Goal

Configure bounded retries for a workflow job, observe attempts and terminal
failure, and ensure cancellation prevents a pending retry from executing.

## Prerequisites

- [ ] A registered project with the built-in workflow service and a deterministic clock.
- [ ] A fixture job that can fail once with a classified `network` failure,
      fail on every attempt, or block while a retry is pending.

## Steps

| # | Action | Expected |
|---|---|---|
| S-188.1 | Set the fixture job's `retries` policy to `{ max: 2, backoff: lin, initialIntervalMs: 50, maxIntervalMs: 100, on: [network] }`, then run it with `kb workflow run --workflow-id=retry/fails-once` | The first network failure is recorded and a retry is queued using the configured linear delay; the fixture succeeds on the next attempt. |
| S-188.2 | Run `kb workflow runs view <runId> --json=status,jobs` | The run is successful and the job's visible `attempt` count is `2`. |
| S-188.3 | Run the always-failing fixture under the same policy and inspect it with `kb workflow runs view <runId> --json=status,jobs` | The terminal run is failed after exactly three total attempts (`max: 2` means two retries); the terminal message identifies retry exhaustion and no fourth attempt is started. |
| S-188.4 | Start the pending-retry fixture, cancel it with `kb workflow runs cancel <runId>`, then advance the deterministic clock past the retry deadline | The run remains cancelled and the fixture execution count does not increase after cancellation. |
| S-188.5 | Start the pending-retry fixture, wait for the first failure to be recorded, stop the workflow runtime before the due time, then restart it with the same project state and an empty cache | Shutdown completes while the retry is pending. The same run and attempt history remain available. No retry starts before its original deadline. Exactly one retry starts when due. |
| S-188.6 | Stop the workflow runtime after it records that the retry started, before its outcome is known, then restart it against the same project state | The runtime does not automatically repeat that attempt. The original run remains available so the user can inspect the interruption and explicitly rerun it. |
| S-188.7 | Upgrade a project with JSON workflow history that predates durable retry scheduling, then open a previous failed or queued run | The original history and inputs remain available. The runtime starts no work from the old attempt. An explicit rerun creates a separate run under the current registration. |
| S-188.8 | Complete two jobs in the same run concurrently through separate runtime clients sharing project state | Both job outcomes and their step outputs remain visible in the run; neither update overwrites the other. |
| S-188.9 | Make a due retry's secret provider unavailable, then submit an unrelated job at the same or lower priority | The unrelated job can run while the retry remains pending; restoring the provider allows the retry to proceed once. |
| S-188.10 | Stop a runtime immediately after a retry starts and restart while its previous heartbeat is still fresh | Once the old owner is confirmed gone, the interrupted attempt is recorded without executing it again. A live owner's attempt is left alone. |
| S-188.11 | Stop the runtime after a job succeeds but before run finalization or dependent dispatch, then restart | The run is finalized if all jobs finished; otherwise eligible dependents are dispatched once without repeating completed jobs. |
| S-188.12 | Run a job with an earlier `continueOnError` step that fails and a later step that retries | The accepted failure is preserved and the retry resumes at the later step without running either earlier step again. |
| S-188.13 | After a retry, route a gate back to an earlier job and restart the runtime immediately after the gate records its decision | The target and its dependents are reset together; only the new generation runs, with no pending retry from the previous generation. |
| S-188.14 | Stop recovery after it records an abandoned attempt, before stopping its local process, then restart before dependent cancellation or run finalization | The local process is stopped before the attempt becomes terminal. Recovery resumes without repeating the attempt and finalizes the run. An external outcome that cannot be established remains unknown and requires inspection before an explicit rerun. |
| S-188.15 | Make recovery temporarily unavailable while the runtime can renew its ownership lease | The runtime remains available, renews its lease, and retries recovery after the service returns. A runtime whose ownership lease has expired stops accepting work. |
| S-188.16 | Resume an interrupted job after a runtime restart | The resumed job is dispatched once using its current state. A stale dispatch cannot start it again. |

## Pass criteria

The retry policy schema is `max`, `backoff` (`exp` or `lin`),
`initialIntervalMs`, optional `maxIntervalMs`, and optional failure-kind `on`
(`services/workflow/contracts/src/schemas.ts:36-52`); job-level policy is
`retries` (`:180-188`) and step-level policy is `retry` (`:115-123`). The
engine increments the attempt, applies `max + 1` total-attempt semantics,
records `willRetry`, schedules the retry, and drops a stale retry when
cancellation changed job state (`services/workflow/engine/src/engine.ts:358-410,412-460`).
The CLI shows `attempt N` and the original job error (`services/workflow/entry/src/commands/runs-view.ts:86-96`), but does not currently identify terminal failure as “retries exhausted.” Keep this case planned until the retry journey exposes a clear exhaustion message and verifies cancellation with a deterministic clock.
