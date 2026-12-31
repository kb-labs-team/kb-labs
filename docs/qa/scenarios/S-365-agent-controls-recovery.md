---
id: S-365
title: Agents — Control and recover a conversation
persona: solo-developer
area: agents
priority: P1
status: active
release: false
modes: [local]
surfaces: [studio, api]
---

## User value

As a developer I can redirect or stop an active run and recover my conversation
without accidentally executing a request twice.

## Prerequisites

Select Agents and Studio with a deterministic provider. Use a task with a
controllable tool call and a second client connected to the same project.

## Steps

| # | Action | Expected |
|---|---|---|
| S-365.1 | Send a correction during a running task. Inspect the response and next iteration. | The client can distinguish routing from application. An applied correction reaches the intended run once. A completed or unknown run reports that it cannot apply the correction. |
| S-365.2 | Submit a second message while the first run is active. Edit and then delete a pending message before it starts. | Pending messages are distinguishable from running work. Editing changes only the pending message; deleting prevents its execution. Submit another pending message and let the first finish. The next message dispatches once. A race with dispatch reports the actual outcome. |
| S-365.3 | Stop during a tool call, then repeat the stop request. | The client sees the stop outcome and any in-flight work settling. No new iteration starts after the stop boundary. Repeated stop does not start work. |
| S-365.4 | Disconnect the client during a run and reconnect after more output arrives. | The persisted conversation and live state reconcile without duplicate turns or a second execution. |
| S-365.5 | Restart the agent host during a run and reconnect. | The client can inspect persisted history and distinguish interrupted work from a live run. Recovery does not silently rerun side effects. |
| S-365.6 | Reload the page with F5 during a running tool call, then stop the recovered run. | The recovered client identifies the active run and can stop it. A missing or already finished run is reported explicitly. |
| S-365.7 | Interrupt the provider stream before completion after a tool has finished. Repeat with partial text, a cancellation, an expired deadline and a persistent failure. | Permit one delayed repeat of the same model request per run only on a recognized premature close before visible output. Preserve prior tool results and apply a successful answer once. Expose recovery in diagnostics. Never retry delivered text, permission errors, cancelled work or completed tool actions. |
| S-365.8 | Finish a run with a report after an unresolved tool failure and a streamed progress message. Inspect Studio, then reload the conversation. | The failed turn displays the terminal reason and retains it in saved history. A report or earlier progress cannot make the run appear successful. If an external runner finished diagnosing an unsuccessful command, Studio retains its final explanation separately from the failed status. Cancelled runs remain cancelled. |
| S-365.9 | Leave one chat with an old unread completed response, start a second passive running chat, and trigger a pending approval or failure in a third chat. Inspect global navigation attention and the unified confirmation card, then approve or open and acknowledge the failing chat. | Using the existing `StudioAttention` contract (`label`, `localized`), the global shell attention dot lights only for actionable blockers (`waitingApproval`, `failed`, `interrupted`) — never indefinitely for passive `unread` chats and never for passive `running` runs. All confirmation cards (`ToolApprovals`, MCP proposals, trigger proposals, plugin activation) share the `AgentGateCard` grammar: localized risk level, reason, `expiresAt` countdown, `Decline` + one solid inverse primary CTA. Pressing `Y` while focused approves one-shot only (never project-wide or trust grants), and `Escape` never rejects a proposal. Acknowledging or resolving the blocker clears the global attention dot immediately. |
