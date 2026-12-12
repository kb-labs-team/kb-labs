---
id: S-020
title: Studio — First login
persona: solo-developer
area: studio
priority: P0
status: active
release: false
modes: [local, secured]
surfaces: [studio]
---

## Goal

Open Studio on a fresh host, authenticate when required, set up a project when the registry is empty, and reach the main Studio with the session intact.

## Prerequisites

- [ ] Platform installed and started with `kb-dev`.
- [ ] Studio base URL recorded by the installation; secured mode has a valid user account.
- [ ] A browser is available.

## Steps

| # | Action | Expected |
|---|--------|----------|
| S-020.1 | Open the Studio base URL in local mode with an empty project registry | Studio opens without a login form and shows the full-screen `Set up your first project` onboarding; the main shell and Dashboard are not rendered. With a valid registered project, Studio opens its Dashboard directly. |
| S-020.2 | In a fresh browser context with no session cookies, open the Studio base URL or a protected deep URL in secured mode | The first `GET /api/auth/me` is anonymous and returns HTTP 401; Studio redirects to `/login` and displays email and password fields. The complete requested destination, including query and hash, is preserved through login. |
| S-020.3 | In secured mode with an empty registry, submit the configured admin email and password | Studio calls `POST /api/auth/login`, loads the authenticated profile, then shows the full-screen project onboarding without rendering the main shell. If a valid project is already registered, it opens the requested Studio page and shows the authenticated account in the main shell. |
| S-020.4 | In secured mode, submit the same email with an incorrect password | The login page remains visible and displays `Invalid credentials`; Studio does not render a blank page. |
| S-020.5 | Refresh Studio after secured login while the registry is empty, then repeat after selecting a project | The session is restored from the session cookies. With no project Studio remains on onboarding; with a registered selected project the authenticated main shell and requested page remain visible. |
| S-020.6 | After selecting a project, navigate from the Dashboard using the Studio sidebar to Projects, Analytics, and Observability | Each selected page title is visible and the sidebar marks the selected section. No main-shell navigation is available before setup completes. |
| S-020.7 | In secured mode, click `Logout` in the Studio sidebar | Studio returns to the login form; reopening the dashboard URL shows the login form again. |
