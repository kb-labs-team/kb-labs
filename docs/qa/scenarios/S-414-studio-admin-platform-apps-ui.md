---
id: S-414
title: Studio — Admin Platform Apps management UI
persona: platform-operator
area: auth
priority: P1
status: active
release: false
modes: [secured]
surfaces: [studio, api]
---

## User value

As a platform operator I can list, register, and revoke Platform Apps (`kbl_app_*`) from Studio Administration without calling Gateway endpoints manually, so machine integrations receive scoped platform capabilities and a one-time credential with a ready-to-use Gateway snippet.

## Prerequisites

- [ ] A secured Gateway deployment with `platformApps` store enabled.
- [ ] A signed-in human browser session holding `platform-settings:read` (and `platform-settings:write` to register or revoke apps).

## Steps

| # | Action | Expected |
|---|---|---|
| S-414.1 | Open `/admin/platform/apps` from Administration navigation as an authorized human operator | Studio calls `GET /auth/apps` and lists registered Platform Apps with name, `appId`, status (`Active` or `Revoked`), project scope (or platform-wide `_platform`), capability tags, and issued/expiry timestamps; `tokenHash` is never displayed, and an empty state renders when no apps exist. |
| S-414.2 | Fill in an app name, select capability checkboxes (`llm`, `embeddings`, `vectorStore`, `cache`, `analytics`, `storage`, `events`), optionally choose a project scope and TTL, and submit | Studio sends `POST /auth/apps` with `{ name, projectId?, permissions: { platform: { ... } }, ttlMs? }`. On success, a one-time reveal card displays `APP_ID`, the minted `kbl_app_*` token, a copyable Gateway usage snippet, and a clear note that the token is shown only once; the app list refreshes immediately without persisting the token in browser storage. |
| S-414.3 | Click **Revoke** on an active Platform App and confirm in the confirmation modal | Studio sends `POST /auth/apps/:appId/revoke`, closes the modal, refreshes the list, and marks the app as `Revoked` with the Revoke button removed. |
| S-414.4 | Navigate to `/admin/platform/apps` as a human user without `platform-settings:read` or as a machine/local non-human session | Route guards block access: human users lacking `platform-settings:read` see the 403 Forbidden view, and machine/local sessions see the human-account-required guard; Administration navigation omits the Platform apps link when `canViewPlatform` is false. |

## References

- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)
- [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md)
- [S-383](./S-383-platform-app-registration-and-host-enrollment.md)
