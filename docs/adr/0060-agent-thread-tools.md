# ADR-0060: Agent thread tools

**Date:** 2026-12-15  
**Status:** Accepted for project-shared pilot  
**Deciders:** KB Labs Team  
**Tags:** agents, threads, context, authorization

## Context

Developers want an agent to inspect and coordinate authorized conversations in
the current project. They also need the agent and Studio to explain context
growth from the same evidence. Existing sessions, run controls, compaction
proposals and usage records provide the starting point. [S-373](../qa/scenarios/S-373-agent-thread-tools.md)
and [S-370.7](../qa/scenarios/S-370-agent-context-accounting.md) describe the
observable outcomes.

## Decision

Expose ordinary agent tools over existing sessions. The authenticated runtime
supplies the project scope and the existing tool authority governs operations
in Ask, Auto and Full. The pilot uses project-shared access without per-thread
access control or a multi-user ownership model. Studio and the tools read
one project-scoped projection of context and usage. Keep execution with the
existing run owner and compaction with the existing proposal and review flow.
No separate thread service or provider adapter is required.

| Tool | Proposed input | Result and boundary |
|---|---|---|
| `thread_list` | optional name filter, bounded limit, continuation | Authorized metadata only. Names can be ambiguous. |
| `thread_info` | explicit thread ID or `current` | Authorized metadata and aggregate context timeline and sources. Read-only. |
| `thread_read` | thread ID, limit, continuation | Bounded content page with a continuation. |
| `thread_send` | explicit thread ID, message, idempotency key | Ordinary message receipt, started or queued. Subject to tool policy. |
| `thread_compact` | thread ID, optional instructions | Creates a reviewable proposal. Subject to tool policy. |

For example, a `thread_info` request for the current thread is

```json
{
  "threadId": "current",
  "detail": "summary",
  "limit": 5
}
```

Summary is the default. The timeline is bounded and returns a continuation when
more snapshots are available. An optional `sources` detail view returns safe
source aggregates. The default timeline contains category totals and deltas. Resolve `current` from the trusted caller's current session. Resolve explicit
IDs inside the trusted project. Never choose between ambiguous names.
Inspection never wakes a thread. Foreign and absent IDs share a
non-disclosing failure. Metadata and aggregate results exclude message bodies,
content-derived excerpts, private file names and tool output. The execution
context supplies the trusted project and sender. Tool policy governs operations
through the normal tool pack. Tool arguments cannot override the project.

A permitted send to an idle thread starts one turn through the run handler.
A busy thread queues one ordinary message through its existing queue. The
originating policy limits the target run and the handoff lineage survives queue
dispatch. Self-sends and cycles are rejected. The
receipt records sender attribution, message ID, started or queued state and
possible usage. Serialize delivery and idempotency checks at the owner.
A retry with the same key and content returns the original receipt. Reuse
with different content fails. Reject self-sends and cyclic handoffs, and apply
existing execution authority and bounded cost controls. This is a new message,
not a correction to an in-flight turn. Compaction creates a proposal only.
An operator explicitly applies or declines it through the existing review
flow. A proposal does not start the target thread. Return a proposal reference
and summary estimates to the agent. The existing project review surface
presents the preview.

## Context and usage

Use a timestamped snapshot of the latest completed model request for
`thread_info` with `current`. The current tool invocation's new output is
absent from that snapshot. Stored-history estimates remain separately labelled:
the current history estimator includes stored tool outputs that may not be
replayed, and omits the assembled system prompt and tool definitions. Actual
requests include runtime instructions, selected history, current task,
middleware changes and tool definitions. Missing request snapshots remain
unknown. Keep source counts disjoint so each estimated token contributes once.
Separate system instructions, AGENTS.md guidance and skills, regular and MCP tool
definitions, chat, file content, tool results and other input where known.
Show aggregate categories and optional safe per-occurrence drilldowns. Category
percentages use the occupied estimated input total as denominator. The ring
uses the model window when known. Otherwise label the compaction-threshold
fallback explicitly or show an unknown ratio. Retain
a timeline of comparable snapshots for explaining changes.

Local token estimates are approximate. Provider-reported cached input is a
subset of input and still occupies context. Never add it again to the source
total. Preserve unknown cache usage and cost. Never infer per-category cache
hits by distributing a provider's aggregate cached input proportionally. The compaction threshold is a
trigger, and the model context window is a separate denominator when known.
Show the denominator and timestamp with each ratio. Run budgets track consumed
prompt and completion tokens at call boundaries. A call can cross a limit
before the next boundary check. Keep main, child, safety and compaction usage
separate and avoid double counting.

For example, two completed request snapshots show 12,000 and 18,000 estimated
tokens. A 4,000-token file result and 2,000-token tool result explain the
increase if their categories are disjoint. A reported 6,000 cached input tokens
remain within input. With a 32,000-token compaction threshold, the latest
estimate is 56% of the threshold. If the model reports a 128,000-token window,
the estimate occupies about 14% of it. Otherwise the window ratio is unknown.
The file result accounts for about 22% of the 18,000-token occupied estimate. An agent can explain this change from authorized
aggregates without reading message bodies.

## Consequences

The implementation can reuse session storage, tool authority, run controls,
compaction review and usage attribution. A shared projection needs explicit
provenance and privacy boundaries. Snapshot capture and source attribution
require verification against the actual model request. The REST/Studio pilot exposes sending only when a shared run owner is available
and the caller can grant the target project checkout. Isolated workspaces cannot
send into the broader checkout. Other runtimes do not advertise delivery.
Multi-user authorization is outside this pilot.
