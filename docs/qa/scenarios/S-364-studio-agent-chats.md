---
id: S-364
title: Studio — Continue and organize Agents chats
persona: solo-developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio]
---

## User value

As a developer I can return to a project conversation, follow delegated work
and inspect changes while keeping my drafts and other chats intact.

## Prerequisites

- [ ] Select an existing registered project with Agents enabled and its orchestrator available.
- [ ] Prepare two chats, a run with nested child tasks and a file change with a diff.
- [ ] In secured mode sign in with access to the project.

## Steps

| # | Action | Expected |
|---|---|---|
| S-364.1 | Open Agents in the selected project, create a chat and send a message. Open another chat and return to the first. | The chat list and conversation share one workspace. Exactly one conversation is open. Its URL and selected row agree and its history is restored. |
| S-364.2 | Pin a chat, rename it, search for the new name, then archive it and open the archive. Restore it. | The pinned chat is easy to find, search finds the renamed chat, and archive removes it from the active list without deleting history. Restore returns it to the active list. |
| S-364.3 | While one chat is open, let another receive a response. Open the other chat. | The other chat indicates unread work until opened. Its status and unread state do not mark the open chat unread. |
| S-364.4 | Follow a run with nested subagents, with one child failing and another completing. | Children appear under their own parents with distinct running and terminal states. Open a child to inspect its work, then return to the parent conversation with its position preserved. |
| S-364.5 | Type an unsent draft, switch chats, then return. Add an attachment and paste a screenshot into the composer. Remove the attachment before sending. | Each chat retains its own draft. The composer shows attached or pasted content and permits removal. Unsupported content is explained. Only the submitted content is sent. |
| S-364.6 | Open a completed turn with file changes, expand one change and collapse it; switch sessions and return to the turn. | The change summary is visible before expansion. The diff is requested on expansion for that session and turn, shows loading or failure when appropriate, and can be retried. Collapsing keeps the conversation in place. |
| S-364.7 | Switch to another registered project while a response is streaming. | The old stream closes and its chats, drafts and updates are absent from the new project. Returning restores only the authorized project's chats. |
| S-364.8 | Navigate the chat list and composer with the keyboard in light and dark themes. | Shared Studio controls show visible focus and meaningful labels. Status, error and selection remain distinguishable; the workspace fits a narrow window. |
| S-364.9 | Select New chat, then select a suggested starting prompt. | The empty workspace groups its title, suggestions and composer together. A suggestion fills the editable draft and focuses the composer without sending a run. |
| S-364.10 | Open a named chat with history, then return to New chat. | The active chat title identifies the transcript. The composer remains at the bottom of the conversation. The empty workspace has no duplicate Agent or project-conversations header. |
| S-364.11 | Open the workspace in light and dark themes at a narrow viewport. Search the chat list and focus the composer controls. | The compact chat navigation and conversation remain usable. Composer controls wrap within the viewport, with visible focus and no clipped actions. |
| S-364.12 | Open Review plan or Run activity from a named chat, inspect details, and close the dialog. | The transcript and draft remain intact. The single-line chat title aligns with the transcript. Compact icon buttons expose Review plan and Run activity through accessible labels and tooltips without overlapping the title at narrow widths. Each action opens a labelled dialog, and closing returns focus to its trigger. Plan approval and run inspection remain available in the dialog. |
| S-364.13 | Drag a supported file over the composer and drop it. Remove it, then use the keyboard to open the attachment picker. | The drop target indicates where the file will be attached. The file appears in the editable draft, with the same validation as paste and the picker. Dropping does not navigate away or send a run. The picker remains keyboard accessible. |
| S-364.14 | Read a conversation with a user message and a long formatted assistant answer in light and dark themes. | User messages are compact bubbles. Assistant answers have readable, high-contrast text and wrap long content. Agent names, timestamps and routing details do not precede the answer. |
| S-364.15 | Use Copy message on a user message and an assistant answer, then open Response details with the keyboard. | Each copy action copies the message text without metadata and announces success or failure. Response details reveals the effective model on demand and can be closed with focus preserved. Existing branching remains available. |
| S-364.16 | Inspect turns containing an internal report, completed tool calls, a running tool and a failed tool. Expand and collapse the tool summary. | An internal report alone produces no action count. Real tool calls have a compact, meaningful summary and expandable rows. Running and failed states remain visible and keyboard interaction works. |
| S-364.17 | Open a failed assistant turn with an execution error. | The failure is clearly labelled and the error message is readable, including long messages. Successful answers and failure details remain distinguishable in either theme. |
| S-364.18 | Send a message to an existing or new chat while the agent is starting. | The submitted message appears immediately, the composer reflects the pending run, and a visible working state explains the wait. The acknowledgement replaces the optimistic message without duplication. A failed start restores the draft and explains the failure. |
| S-364.19 | Follow a response as text arrives in several chunks, with tool activity between chunks, then complete it and reopen the chat. | The first nonempty text of each model call is made available immediately for display before completion, without waiting for a chunk batching interval. Text updates in order and tool activity remains inspectable. The final answer appears once, with its normal actions and history restored. Switching chats never displays another chat's stream. |
| S-364.21 | Send the first message in a new chat while the start response is delayed. After the start acknowledgement, receive ordered text deltas before any conversation snapshot, including text longer than 500 characters, multiple changes from one event, and intervening events without visible changes. | The draft appears immediately with a working indicator. Each received text update is visible before completion, even without a snapshot. A late older snapshot cannot replace newer text or run status. The final answer and user message each appear once. |
| S-364.20 | Send an ordinary conversational request in a long chat, then ask for an explanation requiring project evidence. | A direct answer can finish without a second generation request or model-based evidence check when the run has no evidence requirement. Long chats retain a deterministic session summary without waiting for another model request. Explicit evidence requirements, pending corrections and plan approval remain enforced. |
| S-364.22 | Send a message, then follow a running response through text, a tool call, its completion and a pause before the next text. Let the agent finish after text appears. | One quiet live line shows Thinking… before text, describes the current action during tools, and summarizes completed actions while continuing. A single streaming action has a compact disclosure without repeating its name, duration or running count. Multiple actions and failures retain their summary. A pause after text shows Continuing… and elapsed time reflects the whole turn. Actions remain keyboard-inspectable, internal reports stay hidden, and active text has no duplicate indicator. Completion removes working feedback and preserves formatted text and history. |
| S-364.23 | Send an ordinary request and let the agent report its answer without a confidence value. Repeat with a report missing its answer or with an outstanding correction or required evidence, then inspect the corrected conversation and compact it. | A complete answer can finish without another model request to supply confidence. The answer remains required, and existing correction, evidence and plan checks continue to apply. Rejected report drafts do not appear in the conversation or compaction input, while the failure remains recorded. |
| S-364.24 | Ask the agent to explain a project file, then follow its report after it reads the file. Repeat with a file containing a secret and with a required file that was not read. | The answer completes without an additional model verification call. Required file evidence is still checked deterministically. Missing required reads block completion, and secret content is not included in the answer automatically. |
| S-364.25 | Open a running chat, reconnect while its response is streaming, and wait for completion when requests are handled by different workers. Switch projects and close the chat during another run. | The snapshot identifies the active run, subsequent text and completion appear once in order, and reconnect restores the conversation. Closed connections receive no further updates and other projects receive no events. |
| S-364.26 | Follow a long streaming answer, scroll up to read earlier text, then return to the bottom using the downward arrow. Switch chats and send another request. | New text follows the viewport while at the bottom. Scrolling up preserves the reading position through text and tool updates. A labelled down-arrow action returns to the latest text and resumes following. Opening a chat or sending a request shows its latest messages. |
| S-364.27 | Ask the agent to investigate a complex issue requiring several tool actions. Follow the conversation until it finishes. Then send a simple question. | During the investigation the agent can briefly share a concrete finding and its next direction in the live conversation. Updates are sparse, avoid repeating the same information, and contain no private reasoning. No extra model requests are made solely to produce updates. A simple answer needs no progress update. The final report remains available once. |
| S-364.28 | Open a long chat, scroll through its history and return to the latest message. | Only the conversation history scrolls; the chat header and composer stay visible within the available workspace, without scrolling the surrounding page. |
