---
id: S-374
title: Agents — Configure project skills, MCP servers and instructions
persona: solo-developer
area: agents
priority: P1
status: active
release: true
modes: [local]
surfaces: [studio, api]
---

## User value

As a developer I can inspect and manage the selected project's agent context
and tool connections so I know what an agent can use before it runs.

## Prerequisites

Select a project with Agents enabled, root and nested AGENTS.md files, a
project skill and an MCP test server. Prepare a second project for isolation.

## Steps

| # | Action | Expected |
|---|---|---|
| S-374.1 | Open Agent settings beside Archived chats. Switch among Skills, Instructions and Command permissions, follow the link to Platform MCP settings, then return to the chat. | One project-scoped settings page presents Skills, Instructions and Command permissions as keyboard-accessible tabs using shared Studio controls, plus a quiet link panel to Platform MCP settings (`/admin/platform/mcp` and `/admin/platform/mcp?tab=connect`). The chat and draft are preserved. Switching projects shows only the selected project's settings. |
| S-374.2 | View a skill's description and content, toggle it off and on, then type $ in the composer. | Skill content opens as rendered Markdown in a labelled dialog from its row, without frontmatter, and closes with the keyboard. Skill availability is visible. The agent receives descriptions of enabled skills for selection. Autocomplete offers enabled skills with descriptions and inserts the selected reference without sending the message. |
| S-374.3 | Open Platform settings → MCP servers (`/admin/platform/mcp`), choose Platform or Project scope, add an MCP server using the form or JSON, test it, inspect its tools, edit its configuration and allowed tools, then disable or remove it. | Stdio, SSE and streamable HTTP configurations are supported. Connection status, errors, allowed tools and estimated full-catalog definition tokens are visible. Large catalogs show selected and total counts with filtering and pagination. Secrets use `${KB_MCP_*}` platform references. Project scope inherits platform-level servers with clear provenance and overrides by server ID. |
| S-374.4 | Ask the agent to list, add, test, inspect tools, update and remove MCP servers. Review a proposed change and decline it, then confirm a change. | Changes are proposed in chat and require explicit human confirmation. The complete allowed tool scope can be inspected before approval, with filtering and pagination for large lists. Starting a new process or activating a server in Full mode requires confirmation. Declined changes do not take effect. |
| S-374.5 | List nested AGENTS.md files, read one, select Edit, change its Markdown and use the editor preview. Cancel, then edit and save. Inspect instructions for a directory. | Files and effective instructions render as Markdown. Edit exposes the shared Markdown editor with formatting preview. Cancel discards changes and Save persists the raw Markdown. File switching is unavailable during editing. Applicable instructions appear in root-to-directory order with estimated tokens. |
| S-374.6 | Enable more than 32 tools on a project MCP server. Ask the agent to list servers, test and inspect a server, propose a change, then find a tool by name or description, inspect its parameters, and call it. Try a tool outside the allowlist. | The agent receives a bounded search and call interface for each large server catalog. Management responses show counts and available estimates without returning the full catalog. Search returns matching allowed tools and their schemas without executing them. Calls use the existing tool policy and reject unknown or unapproved tools. Smaller catalogs remain directly available. |
| S-374.7 | Open an MCP server configuration in Platform settings → MCP servers on a short viewport and scroll through its fields. | Settings scroll within the full main workspace; the scrollbar is at its outer edge and all fields remain reachable. |
| S-374.8 | Enable a connected MCP server with a large allowed catalog. In an agent chat search for an allowed tool by name and description, including a workflow runs or crons listing. Inspect the result without calling it. Repeat when the built-in server still points at a closed local gateway port. | The agent can discover allowed tools and their parameter schemas through tool search. Search does not execute the tools or expose tools outside the allowlist. Only the built-in project endpoint without credentials can recover through the current local gateway after a refused connection. Custom servers keep their configured address. |
| S-374.9 | On a project with a live gateway URL and no enabled `kb-labs` MCP server, open Platform settings → MCP servers (`/admin/platform/mcp`) in Project scope. Use *Connect built-in KB Labs MCP*, review the confirmation dialog and cancel, then repeat and confirm activation. Use *Copy MCP config* both with clipboard available and unavailable. | Settings expose the project's built-in `kb-labs` Streamable HTTP endpoint without secrets. *Connect built-in KB Labs MCP* pre-fills `{ id: "kb-labs", name: "KB Labs", transport: "http", url, enabled: true, allowedTools: [] }` and routes through the explicit activation confirmation modal (preserving S-374.4; never auto-connecting or auto-saving silently). Cancelling leaves no server saved; confirming saves it. *Copy MCP config* copies `{ "mcpServers": { "kb-labs": { "type": "http", "url": "..." } } }` without secret values and shows a fallback notice with the config JSON when clipboard access is unavailable. |
| S-374.10 | In an installed local project without .agents or AGENTS.md, open Skills, view the platform plugin and workflow guides, toggle one off and inspect $ completion. Run a relevant task in Native and Codex Ask. Repeat using an explicit reference and a same-named checkout skill. | Both runners get the same enabled catalog. Descriptions are available up front. A selected skill loads once on explicit reference or via a read-only tool by name. Disabled skills are unavailable through the catalog and tool, and checkout content takes precedence. No project instructions are written and no command or MCP permissions change. |

## Release 1 scope

Part of Release 1 **WOW-2** (`S-374.4`, `S-374.8`, `S-374.9`), **WOW-4** (Skills `$`, MCP catalogs >32 tools, `AGENTS.md`), and the **Foreign-Repo Smoke Gate** (see [stable-release-plan.md](../../product/stable-release-plan.md)). Built-in MCP activation always requires explicit human confirmation (never silent auto-connect); project MCP runs only in project-checkout chats because isolated git worktree runs intentionally omit project MCP (`plugins/agents/src/rest/handlers/run-handler.ts:279-281`).
