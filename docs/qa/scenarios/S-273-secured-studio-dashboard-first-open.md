---
id: S-273
title: Secured Studio — choose a project folder from the Host
persona: solo-developer
area: studio
priority: P1
status: active
release: false
modes: [secured]
surfaces: [studio]
---

## Goal

As a signed-in administrator in secured mode, choose a project folder from the
Host in the first-project welcome flow, with manual path entry available as a
fallback.

## Prerequisites

- [ ] A secured-mode fixture with a signed-in administrator, healthy gateway, and no registered projects.
- [ ] The secured account has permission to register projects.
- [ ] A writable project folder. The Host folder picker requires a graphical Host and an available loopback listener. A browser on the Host can use it directly; a remote browser can use it when an SSH tunnel makes the listener reachable, with a person choosing in the dialog on the Host. Without loopback access or on a headless Host, manual path entry is available.

## Steps

| # | Action | Expected |
|---|---|---|
| S-273.1 | In secured mode with no registered projects, sign in as the administrator and open `/` on a graphical Host with its loopback listener available, either in the Host browser or through a remote browser connected by SSH tunnel; choose a folder through the Host folder picker and continue | Studio shows the `Welcome to KB Labs` state. The Host opens a native folder dialog; a person chooses the folder on the Host and its path appears in the welcome form. Continuing registers and selects the project, opens the dashboard, and keeps the administrator signed in. The folder contents are not changed. |
| S-273.2 | In the secured welcome flow on a graphical Host with its loopback listener available, either in the Host browser or through a remote browser connected by SSH tunnel, enter a path and cancel the Host folder picker in the dialog on the Host | The welcome screen remains open, the entered path is unchanged, no project is registered or selected, and the administrator remains signed in. |
| S-273.3 | In the secured welcome flow with no loopback access to the Host listener or with a headless Host, attempt folder selection, enter a valid path manually, and continue | Studio does not open a native dialog and explains that folder selection is unavailable; manual path entry remains usable. Submitting registers and selects the project and opens the dashboard while retaining the administrator session. |
