---
id: S-046
title: Studio — Switch project context and inspect its extensions
persona: solo-developer
area: studio
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio]
---

## Goal

A Studio user selects among registered projects and verifies that each shows its own plugin set while adapters remain platform-owned.

## Prerequisites

- [ ] Studio host, two registered projects, Agents attached to both projects, and Commit attached only to project B.

## Steps

| # | Action | Expected |
|---|---|---|
| S-046.1 | Open Studio and select the project named `project-a` in the project selector | The active project selector displays `project-a`. |
| S-046.2 | Open `/marketplace` with project A selected | The Marketplace view's Plugins section lists `@kb-labs/agents` and not `@kb-labs/commit`; the built-in workflow service is not listed as a project plugin, and no project adapter settings are shown. |
| S-046.3 | Select the project named `project-b`, then reopen `/marketplace` | The selector displays `project-b` and the Marketplace view's Plugins section lists `@kb-labs/agents` and `@kb-labs/commit`; platform adapter bindings remain global. |
| S-046.4 | With a registered project selected, open Projects; then unregister the last project and request the Projects route again | The table shows each registered project's name, path, runtime status, `.kb/` declaration, and last-used value. Once the registry is empty, the Studio-wide S-336 onboarding gate replaces the Projects page; the empty table is not rendered inside the main shell. |
| S-046.5 | Choose Add project, enter an initialized project folder, and select Register | A success message identifies the registered folder and the project appears in the table. |
| S-046.6 | Choose Remove for the new project's row and confirm with Unregister | The row disappears and Studio reports `Unregistered <name>; files were not touched.`; project folder and runtime state remain. |
