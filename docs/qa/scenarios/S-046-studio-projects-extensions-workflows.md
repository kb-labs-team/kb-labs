---
id: S-046
title: Studio — Switch project context and inspect Marketplace state
persona: solo-developer
area: studio
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio]
---

## Goal

A Studio user selects among registered projects and manages each project’s plugins from Marketplace while platform adapters remain global.

## Prerequisites

- [ ] Studio host, two registered projects, project A without plugins, and project B with Commit attached.
- [ ] A writable project folder; local and secured fixtures, with the secured fixture signed in as an administrator. The Host folder picker requires a graphical Host and an available loopback listener. A browser on the Host can use it directly; a remote browser can use it when an SSH tunnel makes the listener reachable, with a person choosing in the dialog on the Host. Without loopback access or on a headless Host, manual path entry is available.

## Steps

| # | Action | Expected |
|---|---|---|
| S-046.1 | Open Studio and select the project named `project-a` in the project selector | The active project selector displays `project-a`. |
| S-046.2 | Open Marketplace with project A selected and choose Installed | Marketplace shows that project A has no installed plugins; the built-in workflow service is not listed as a project plugin, and adapter bindings are not editable at project scope. |
| S-046.3 | Select the project named `project-b`, then reopen Marketplace Installed | The selector displays `project-b` and Marketplace lists only `@kb-labs/commit`; platform adapter bindings remain global. |
| S-046.4 | Open Projects | The table shows each registered project's name, path, runtime status, `.kb/` declaration, and last-used value; an empty registry instead shows `No projects registered` and `Add project`. |
| S-046.5 | Choose Add project, enter an initialized project folder, and select Register | A success message identifies the registered folder and the project appears in the table. |
| S-046.6 | Choose Remove for the new project's row and confirm with Unregister | The row disappears and Studio reports `Unregistered <name>; files were not touched.`; project folder and runtime state remain. |
| S-046.7 | In Projects, in local mode and then as a signed-in administrator in secured mode, open Studio on a graphical Host with its loopback listener available, either in the Host browser or through a remote browser connected by SSH tunnel; choose Add project and select a folder through the Host folder picker, then choose Register | The Host opens a native folder dialog; a person chooses the folder on the Host and its path appears in the form. Registering succeeds and the project appears in the Projects table with its path; the folder contents are not changed. |
| S-046.8 | In Projects on a graphical Host with its loopback listener available, either in the Host browser or through a remote browser connected by SSH tunnel, enter a path and cancel the Host folder picker in the dialog on the Host | The Add project form remains open with the entered path unchanged; no project is registered. |
| S-046.9 | In Projects with no loopback access to the Host listener or with a headless Host, attempt folder selection, then enter a valid path manually and choose Register | Studio does not open a native dialog and explains that folder selection is unavailable; manual path entry remains usable. Registration succeeds and the project appears in the table. |
