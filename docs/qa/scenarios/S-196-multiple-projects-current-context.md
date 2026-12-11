---
id: S-196
title: Projects — Register repositories and select the current project
persona: solo-developer
area: config
priority: P0
status: planned
release: true
modes: [local, secured]
surfaces: [cli, studio]
---

## Goal

Register several real repositories on one installed platform, see the registry,
and have CLI operations resolve the intended current project. Studio project
selection applies only when Studio is included in the installation.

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
| S-196.5 | When Studio is included in the installation, open it, select Project A, then select Project B in the active project selector | The selector shows the selected project name after each change; project pages load data for that selected ID. On reload, Studio restores the last selected registered project, or selects the first registered project if the saved ID is no longer registered. This step does not apply when Studio was not selected. |

## Dependencies

- S-043 covers registry and extension isolation details.
- S-046 covers Studio project management and project-specific extension views.
- CLI current-project resolution by cwd is an owner-approved product expectation
  that is not yet completely represented by current root discovery.
