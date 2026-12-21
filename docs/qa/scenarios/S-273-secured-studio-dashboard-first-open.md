---
id: S-273
title: Secured Studio — authenticate before empty-registry project onboarding
persona: solo-developer
area: studio
priority: P1
status: historical
release: false
modes: [secured]
surfaces: [studio]
superseded_by: S-336
---

## Goal

In secured mode, authenticate as an administrator before seeing project
onboarding when no project has been registered; keep the main Studio shell
gated until a project is selected.

## Prerequisites

- [ ] A secured-mode fixture with a signed-in administrator, healthy gateway, and no registered projects.
- [ ] The secured account has `platform-settings:read`.
- [ ] The current default Studio journey seeds a project; a dedicated no-project secured fixture is still needed to verify this case.

## Steps

| # | Action | Expected |
|---|---|---|
| S-273.1 | In secured mode with no registered projects, open a protected Studio URL anonymously, then sign in as the administrator; request `GET /api/v1/projects` with the authenticated Gateway session | The anonymous user sees the login page first; a failed login remains there. Successful login returns to the full-screen S-336 project onboarding, not the Dashboard shell. The protected destination, including query and hash, is preserved until project setup succeeds. The authenticated project registry returns HTTP 200 with an empty `data` array; no sidebar, status bar, project selector, Dashboard, or Marketplace page is rendered before a project is selected. |
