---
id: S-372
title: Agents — Select reasoning effort from the CLI
persona: solo-developer
area: agents
priority: P2
status: active
release: false
modes: [local]
surfaces: [cli, api]
---

## User value

As a developer running an agent from the CLI, I can select a supported reasoning effort and receive an actionable error before execution when it is unavailable.

## Steps

| # | Action | Expected |
|---|---|---|
| S-372.1 | Run `kb agent run --task "Inspect the project" --reasoning-effort high` with a provider advertising high effort for the selected tier. | The agent starts and the provider receives high effort through the common LLM contract. |
| S-372.2 | Repeat with a provider that does not advertise high effort, then use an invalid effort value. | Each invocation returns an actionable error before starting the agent or invoking the provider. Omitting the flag retains the provider default. |
| S-372.3 | Configure distinct models for small, medium and large. In worker-pool mode run `kb agent run --task "Reply OK" --tier large` and repeat for medium and small with fresh sessions. Inspect provider requests and each session trace. | Each request and the corresponding response trace show the model configured for the selected tier. Concurrent runs retain their own selection. |
| S-372.4 | Run an agent with working memory enabled when fact extraction returns an empty JSON array or malformed text, then record more protected corrections than the sheet's entry limit. | Empty extraction completes without another provider call, malformed output completes without hanging, and recording corrections returns without silently losing protected entries. |
| S-372.5 | Add two corrections with similar wording but different values. Repeat the newer correction verbatim, then explicitly supersede the earlier entry. | Different corrections remain distinguishable, with the most recent first. Only the repeated value gains a confirmation. Explicit supersession removes the identified obsolete entry. |
| S-372.6 | Run `kb agent run --task "Update the fixture and verify the changes"` against a controlled provider. Make successful edits with `fs_write`, `fs_patch` and `fs_replace`, then attempt a failed edit and an identical rewrite. Continue until sliding recap drops the edit rounds. Inspect the next main provider request and start a fresh run. | The request retains a bounded record of successful changes with their paths, operations and measurable details, such as a line range or replacement count. The record omits the raw file contents, failed edits and identical rewrites. Core instructions require checking the result and running relevant tests. A recorded matching read-back verifies the written text. A second read is needed only for a remaining question. The edit record reminds the agent to run relevant checks and reuse passes until another edit. A fresh run has no edit record from the earlier run. |
| S-372.7 | Run `kb agent run --task "Update the existing fixtures"` against a controlled provider. Apply `fs_replace` to several files, repeat a successful replacement on one file with new text, and attempt a replacement that fails on a different file. End the run with an incomplete report and inspect `agent:end` in the session trace. | `filesModified` lists each successfully edited path once. The failed edit is absent, `filesCreated` is empty, and the final event still records the incomplete outcome. |
| S-372.8 | Run a command through the governed plugin runtime with a provider advertising high effort. Probe an allowed tier, a pinned model, a forbidden model and a legacy provider. | Capability lookup preserves the selected tier and applies the same model authorization and pinning as completion. A forbidden model never reaches the provider. Legacy providers retain default effort only. |
| S-372.9 | Run a CLI task in a fresh session and then send the same text again. Inspect the provider messages and turn IDs. | The current task appears once per submission. The runner receives the ID used to persist that user turn and retains earlier identical submissions. |
| S-372.10 | Use `fs_read` and `fs_replace` on a fixture in an agent run. Attempt a second replacement with text that is absent, then inspect the run's file change history. | The successful replacement is recorded as a patch with the file path, run ID and before and after snapshots. The failed replacement adds no history entry. |
| S-372.11 | After a recorded edit, change the file separately and run `kb agent rollback --session-id fixture --file sample.txt --json`. Repeat with the file still matching the recorded edit and with consecutive edits to the same file. | Rollback reports a conflict and preserves the later edit. When the current contents match the recorded change, rollback restores the original content. Consecutive changes roll back from newest to oldest. A conflict also prevents rollback of earlier changes to that file. |
| S-372.12 | Edit a file separately after a recorded `fs_replace`. As a human operator, send `POST /sessions/:sessionId/rollback` to the Agents API with the replacement's ID in `changeIds`, then repeat with `skipConflicts: true`. Repeat the default rollback for an earlier change when the same file has a newer unselected snapshot with the same timestamp. | The default request reports the conflicting change ID and preserves the current file, including when a newer unselected snapshot has the same timestamp. The explicit override applies the selected rollback and restores its recorded before snapshot. |
| S-372.13 | Run an agent through Studio and CLI and inspect the run trace, index and trace stats. Include a read, a confirmation and a provider reply. Repeat with a truncated trace, a failed root result, a successful child and a resumed vendor turn. | Both paths expose timings, tool outcomes and reported usage by run ID without copying chat, arguments, credentials, tool output or streaming chunks into operational traces. A child cannot finish its parent. Missing completion is incomplete, a negative result is failed, and only explicit root success counts. Unknown token, cache and price values remain unknown. A vendor turn total is separate from individual requests. |
