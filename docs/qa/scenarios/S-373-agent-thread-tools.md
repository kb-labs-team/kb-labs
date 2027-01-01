---
id: S-373
title: Agents — Inspect and coordinate project threads
persona: solo-developer
area: agents
priority: P2
status: active
release: false
modes: [local]
surfaces: [agent, api, studio]
---

## User value

As a developer I can let an agent inspect and coordinate threads in the
current project under the platform's existing tool policy.

## Prerequisites

Prepare two projects, multiple threads in one project with similar names, a
busy thread and an idle thread. Exercise the existing project scope and tool
policy in Ask, Auto and Full modes. Include a thread from another project.

## Steps

| # | Action | Expected |
|---|---|---|
| S-373.1 | From an agent, filter `thread_list` by name, then use `thread_info` with `current` and with an explicit project thread ID. Try a name matching multiple threads. | The normal thread tools show only authorized metadata in the current project. `current` resolves to the caller's current thread for inspection. An ambiguous reference requests an explicit choice without selecting or changing a thread. Inspection never starts work or sends a message. |
| S-373.2 | Use `thread_read` on a project thread with a small page limit, then follow the returned continuation. Inspect it with `thread_info` and repeat a read denied by the existing tool policy. | Read results are bounded and can be continued without repeating or skipping entries. Info returns metadata and aggregates without message bodies or tool output. A denied read reveals no content. |
| S-373.3 | Use `thread_send` with an explicit target and a message, first while the target is busy and then while it is idle. Read the target while it saves its response. Retry the same request with the same idempotency key, then reuse the key with a different message. | An authorized send queues one ordinary message for a busy target and starts one turn for an idle target. A concurrent reader sees a complete history with the delivered message and sender intact. The receipt identifies the message and whether it started or queued, attributes the agent sender and makes possible usage visible. A retry returns the original receipt without duplicate delivery. Reusing the key for different content reports a conflict without delivery. Self-sends and cyclic handoffs are rejected without starting further work. |
| S-373.4 | Use `thread_compact` on a thread with history, inspect the proposal, then decline or apply it through the existing review flow. | The tool proposes compaction only. The original history remains unchanged until an authorized person explicitly applies the reviewed proposal. Declining preserves history. The request does not start the target thread. |
| S-373.5 | Repeat list, info, read, send and compact under the existing tool policy in Ask, Auto and Full, using a foreign-project ID and a nonexistent ID. | The platform project scope bounds every operation. Existing tool policy governs inspection and mutations in each mode. Foreign and absent IDs do not disclose existence or metadata; denied operations have no delivery, compaction or execution side effects. No per-thread access system is required. |
| S-373.6 | Ask the agent why a neighboring thread grew. Have it find the thread with `thread_list` and inspect its timeline and source breakdown with `thread_info` without calling `thread_read`. Compare the authorized summary with Studio. | The agent can explain growth from permitted aggregate estimates and timeline changes. The view identifies the last actual model request snapshot and its time, and distinguishes it from stored history. Missing snapshots remain unknown. Categories and drilldowns expose no private names, message content or tool output; inspection never wakes or runs the thread. |
| S-373.7 | Start a Studio agent chat with thread tools available and send a simple greeting. | The model request reaches the configured provider and the chat receives a response without a circular reference error. Shared tool schema fields remain available in the request. |
| S-373.8 | Run an agent chat with a deterministic provider. Have it perform enough file reads to exceed the configured sliding history window, then capture the final-iteration tool request. | The request contains the project instructions, current task, context-filter summary or notice, working memory or run status when available, and final-iteration guidance. It excludes the dropped rounds and preserves the remaining tool call and result pairs. |
