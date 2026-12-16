---
id: S-196
title: Projects — Register repositories and select the current project
persona: solo-developer
area: config
priority: P0
status: planned
release: true
modes: [local, secured]
surfaces: [cli, studio, agent, api]
---

## Goal

Register several real repositories on one installed platform and use the same
registered project identity through CLI, Studio, and MCP. Each entry point gets
the project from its own context: CLI from its current working directory,
Studio from its shared sidebar selector, and MCP from its project-scoped
connection. Project operations must not silently switch to another project.

## Prerequisites

- [ ] One installed platform and two initialized Git repositories, Project A and Project B. Studio is present only for the optional Studio selection step.
- [ ] Project A and Project B have distinct names and registered paths.

## Steps

| # | Action | Expected |
|---|---|---|
| S-196.1 | From outside both repositories, run `kb project add "$PROJECT_A" --json` and `kb project add "$PROJECT_B" --json` | Each command succeeds and returns a distinct project ID, name, and canonical absolute path. Both repository directories remain intact. |
| S-196.2 | Run `kb project list --json`, then run `kb project show` from inside each repository | The list contains both registrations; `project show` identifies Project A from A's cwd and Project B from B's cwd, including each project's ID and path. |
| S-196.3 | Install the Commit plugin in each project if it is not already installed; set a distinct `plugins.commit.scope.scopes` value from each project root; then run `kb config show --json` from a subdirectory of Project A and Project B | Each command resolves the nearest registered project containing cwd and reports that project's own Commit settings with project provenance. No persistent `kb project use` selection is required. |
| S-196.4 | From a directory that is not inside any registered project, run a project-scoped CLI command | The command fails with a typed `KB_PROJECT_UNKNOWN` error that explains no registered project contains cwd and gives the exact next action: `kb project add <path>` or `cd` into a registered project. A local-only command that needs no project still works there. |
| S-196.5 | When Studio is included in the installation, select Project A and then Project B in the shared sidebar project selector | The selector shows the selected project name after each change; project pages, including every Workflow page and Marketplace project-plugin action, use that selected ID. On reload, Studio restores the last selected registered project, or selects the first registered project if the saved ID is no longer registered. There is only one active project choice in Studio. |
| S-196.6 | In Studio, open Analytics Overview, switch from Project A to Project B using the shared sidebar selector, then switch back quickly; repeat with the sidebar collapsed and force an analytics request to fail | During each switch, previous-project data disappears and the page shows loading until the newly selected project's data is ready. A failed request shows its error state without restoring prior-project data. Fast switches settle on the most recently selected project's data only. The project name remains accessible when the sidebar is collapsed. |
| S-196.7 | From a nested directory in Project A, run `kb mcp config codex --json`; repeat from Project B and from a supported worktree owned by Project A | Each result contains the owning registered project's ID and an MCP URL under `/api/v1/projects/<that-project-id>/mcp`. A worktree's execution directory does not become a new project or change the owning project ID. |
| S-196.8 | Connect MCP to Project A and Project B using their project-scoped endpoints, then request each tool catalog | Each catalog is built for the project named in that connection; an A-only plugin tool is absent from B. Switching the Studio selector does not retarget either MCP connection. |
| S-196.9 | From an unregistered directory, invoke a project-scoped CLI operation and request an MCP endpoint with an unregistered project ID | CLI returns a typed `KB_PROJECT_UNKNOWN` error with a registration or directory hint; MCP returns the catalogued project error without a tool catalog and without starting a project runtime. Neither surface falls back to the first registered project. |
| S-196.10 | Request `GET /api/v1/plugins?projectId=<Project A ID>` and attempt `POST /api/v1/plugins/install` for a known fixture package using Project A's ID, then repeat with A's name/path, an unknown ID, a disabled project, and a registered project whose directory is missing | Project-scoped Host operations accept only an exact registered ID whose project is active and available. Invalid references return `KB_PROJECT_UNKNOWN` without inventory data, package installation, or project-state changes. A corrupt registry still returns its typed registry error rather than being reported as unknown. Project management commands may continue to resolve explicit names/paths. |

## Dependencies

- S-043 covers registry and extension isolation details.
- S-046 covers Studio project management and project-specific extension views.
- S-045 verifies the MCP endpoint and tool contract; S-198 verifies workflow
  ownership through worktrees and asynchronous runs.
