---
id: S-471
title: Native delegation verifies requested artifacts
persona: solo-developer
area: agents
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [agent, cli, studio]
---

## Goal

A developer delegating implementation can distinguish a submitted task from a child that actually changed the requested files.

## Steps

| # | Action | Expected |
|---|---|---|
| S-471.1 | Submit a research task with required artifact paths. | Submission fails with an explanation that the selected preset cannot write artifacts. |
| S-471.2 | Submit an execute task with required artifact paths, then collect a child that reports completion without changing them. | Collection reports failure and identifies the missing artifact paths. |
| S-471.3 | Submit an execute task with required artifact paths and collect a child that changes all of them, including a content replacement with fs_replace. | Collection reports success and lists the recorded changes. |
| S-471.4 | Submit a research task without required artifact paths. | A successful research result remains collectable without file changes. |
| S-471.5 | End a Native run with an explicit blocked or failed report. Repeat with a missing report receipt and with a validator exception. | The root run and its child cannot claim success. A blocked report preserves the explanation. A validation failure identifies the missing check. |
| S-471.6 | Block a completed answer with a runtime validator. Repeat with a direct answer. | The returned result is unsuccessful and names the reason. A terminal event for the run must never advertise success before validation. |
| S-471.7 | Fail verification and then run an unrelated successful command. Repeat a failed install-and-verify chain as separate commands in the same folder, logging the final verification. Retry verification successfully and inspect an optional local module with a missing lookup. Repeat with failed edits to two files and fix only one. | An unrelated command or file cannot clear an unresolved failure. After edits, the native runner gives one chance to resolve outstanding command failures before accepting a complete report. A blocker or denied operation never triggers an automatic retry. A successful retry clears its own operation. For simple install-and-verify chains each install and the verification must succeed. When the executor observed a successful install followed by a failed verification, fix the error and rerun verification alone in that directory. The plugin may then be offered without reinstalling. Without step evidence the full chain is still required. Redirecting verification to a local log preserves the command identity. A fallback, different directory or partial retry cannot clear the failure. An optional module lookup miss remains visible without invalidating a verified build. Approval checks still apply to every command. |
| S-471.8 | Open a failed vendor run without a stop reason, a blocked Native report, a validator rejection and an aborted run. | Studio marks all failures as failed with a visible reason. A stopped turn is cancelled. None becomes completed after reloading. |
| S-471.9 | After editing, fail two commands, retry only one successfully and inspect an unrelated file. Attempt completion. Repeat with a partially successful install chain. | The correction identifies outstanding calls by their original IDs. It omits resolved calls, raw arguments and command output, and distinguishes completed steps from the missing check. It cannot grant permission or execute a retry. |

For implementation delegation, select the execute preset and specify the required artifact paths. A child report alone cannot establish that these files changed. Research remains read-only and its completion describes research only.
