---
id: S-490
title: Scoped workflow inspection through project MCP
persona: project-developer
area: mcp
priority: P1
status: active
release: false
modes: [secured]
surfaces: [api, agent]
---

## Goal

A developer with project and workflow read access can inspect workflow definitions and runs through MCP without granting execution or mutation rights.

## Steps

| # | Action | Expected |
|---|---|---|
| S-490.1 | List MCP tools with a project-scoped PAT carrying `projects:read` and `workflows:read`. | Workflow definition list and view, run list, view, status and logs, and health tools appear. Workflow execution and mutation tools do not appear. |
| S-490.2 | Call the visible workflow inspection tools with valid arguments. | Requests reach the workflow service with the caller identity and project scope intact. |
| S-490.3 | Call a workflow mutation or an unknown tool, or list and call with an unrelated or zero-permission PAT. | No workflow inspection access is granted to the unrelated caller. Mutations remain forbidden to the read-only caller and unknown tools are rejected without dispatch. |
| S-490.4 | Apply an explicit matching policy deny and list and call the affected workflow inspection tool. | The tool is hidden and the call returns `KB_AUTH_FORBIDDEN` without dispatch, including for wildcard callers. |

## Pass criteria

Listing and invocation enforce the same authorization. Existing service policies and downstream project authorization remain in force.
