---
id: S-370
title: Agents — Inspect context and account for usage
persona: solo-developer
area: agents
priority: P1
status: planned
release: false
modes: [local]
surfaces: [cli, studio, api]
---

## User value

As a developer I can see what consumes context, manage a long conversation and understand the cost of the whole run.

## Prerequisites

Select Agents and Analytics with a deterministic provider. Prepare a session with multiple context sources, a child task and enough turns to trigger compaction.

## Steps

| # | Action | Expected |
|---|---|---|
| S-370.1 | Open the context inspector before and after a turn. Expand source categories and repeated tool names. Repeat with provider cache statistics present and absent. | Collapsed summaries show category totals and counts for system, MCP tools, tools, chat, files and other sources when present. Expanding a repeated tool shows its count and per-occurrence estimates. Provider-reported cached input is distinguished from unknown cache usage and from local estimates. Cached input still occupies context. |
| S-370.2 | Request manual compaction with instructions, inspect the proposed summary and before/after estimates, then choose whether to apply it. Repeat with automatic compaction enabled. | The guided flow preserves the original when declined and records an applied summary when accepted. Automatic compaction follows the configured threshold and is visible in history. |
| S-370.3 | Branch from an earlier turn after compaction and continue both branches. | The new branch retains its source reference and independent history. Continuing one branch does not alter the other. |
| S-370.4 | Run a child task and a safety check, then open Analytics AI spend and filter by the run ID. | Usage and available costs are separated for main execution, child tasks, safety checks and compaction. Totals reconcile without double counting. Missing provider usage or prices are marked unknown. Other runs are excluded. |
| S-370.5 | Inspect the context indicator beside Send and Stop in an existing chat. Focus or hover it before and after a turn settles, apply a compaction proposal, and change the compaction threshold. Repeat with zero tokens in dark theme, in a new chat, and when context, model window or settings are unavailable. | The compact indicator stays centered immediately left of Send or Stop. When the model window is known, the ring and tooltip show estimated input relative to that window. When it is unknown, the fallback is clearly labeled as the compaction threshold if available. No remaining model capacity is invented. Both rings have visible tracks at zero in either theme. New chats omit the indicator. The inspector refreshes after each change. Unknown estimates and cache usage remain explicit. Incomplete responses leave the conversation usable and offer retry for unavailable details. |
| S-370.6 | In an existing chat, read the compact ring's tooltip, open the summary, then expand the inspector's source breakdown, cache details and timeline as needed. Repeat when the provider's model window or cache statistics are unavailable. | The ring leads to a concise token summary with the model window when known and the compaction trigger shown separately. Detailed sources, cache and timeline remain optional. An unavailable model window or cache statistic is marked unknown. A threshold fallback is labeled as a trigger and never presented as the model window. |
| S-370.7 | Prepare a context with system instructions, AGENTS.md guidance, skills, regular and MCP tool definitions and outputs, chat, and files. Expand repeated tool calls and compare timeline snapshots where tool output rises by 12,000 tokens and chat falls by 2,000. Repeat with zero occupied input. | Each estimated token belongs to one source category. AGENTS.md guidance and skills have separate totals and percentages. Tool definitions are separate from outputs, and MCP definitions and results remain identifiable. Category pie percentages use occupied estimated input as their denominator and are unavailable at zero. Repeated tools show counts and per-occurrence estimates. All views share the same estimate. The example shows a net increase of 10,000 tokens, with decreases and unchanged turns also represented. Provider-reported cached input is a subset of input and is never added to the total again. |
| S-370.8 | Expand the context source breakdown and inspect the timeline after successive requests with the same available tools. | The breakdown describes the latest request and distinguishes tool definitions, MCP definitions, tool calls and results. Definitions describe available tools, and identical definitions in independent requests do not accumulate. Timeline categories use the same labels. |
| S-370.9 | Start an agent run with a small tool set, search for a tool by name or group, and continue the run. Open the context inspector. | The latest request shows base and dynamically loaded tool definitions separately. Search results identify available tools and selected typed tools appear in subsequent requests of this run. MCP definitions remain identifiable. |
| S-370.10 | Search for tools in one run, then start a separate run and inspect its available tools. Repeat in Plan mode and with an authorized large MCP tool collection. | Loaded tools do not carry into another run or thread. Plan tools appear in Plan mode, role-specific helpers follow the role, and unauthorized tools remain unavailable. Deferred MCP search and call continue to work. |
| S-370.11 | Run an agent with project instructions, a task with target directory constraints, and session memory. Inspect the next request's context sources after progress guidance is added. | Core instructions avoid repeating workflow rules; task constraints and project guidance remain available. The inspector identifies core instructions, project guidance, skills and additional runtime guidance separately without counting any text twice. |
