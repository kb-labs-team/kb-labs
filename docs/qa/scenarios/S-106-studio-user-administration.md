---
id: S-106
title: Studio — administer users and invites
persona: team-admin
area: studio
priority: P0
status: active
release: false
modes: [secured]
surfaces: [studio]
---

## Goal

A tenant administrator manages users and pending invites from one secured Users page.

## Prerequisites

- [ ] Secured gateway and signed-in tenant-admin account with `users:read`, `users:write`, `invites:read`, and `invites:write`.
- [ ] One active member, one disabled member, and one pending invite in the tenant.

## Steps

| # | Action | Expected |
|---|---|---|
| S-106.1 | Choose Administration → Team & Access → People in Studio | Studio opens `/admin/users` with `Members` and `Invites` tabs (`Members` active by default). All columns (`Email`, `Role`, `Status`, `Actions`) remain readable without horizontal clipping at `1440×900`, and no duplicate inline Invites section appears below the table. It does not list users from another tenant. |
| S-106.2 | Switch to the `Invites` tab (or open `/admin/invites`), open the Invite dialog, enter an email, select `member`, and submit | The page creates the invite and copies its activation link; the pending invite appears with email, selected role, and expiry. |
| S-106.3 | Revoke the pending invite from the Users page | The invite becomes revoked in the list and its activation link is rejected by `/auth/activate` with HTTP 422 `invalid_invite`. |
| S-106.4 | Generate a password reset link for an active user and choose Copy | The page copies the 24-hour reset URL; it sends no email. |
| S-106.5 | Disable then enable the member | The list changes status to `disabled` then `active`; while disabled, the user's existing session receives HTTP 401 on its next protected request. |
| S-106.6 | Change an active member's role to admin, then back to member | The role selector is labelled with the user's email. The row shows the updated role after each save and `/auth/permissions` reflects the role's corresponding permissions. |
| S-106.7 | On /admin/users as Owner in EN and RU (1440×900, 834×1194, and 390×844), inspect Owner row actions, invite a new member, activate them on /activate, generate a reset link for the active member, and disable/re-enable them | Owner's Copy reset link and Disable actions stay disabled with UI-kit tooltips guiding password changes to Settings → Password (never triggering a 409 error alert); RU action buttons stay aligned on one row; inviting and activating a fresh member adds them to Members where reset link succeeds (201) and disable/enable toggles live; Invite dialog and Members/Invites screens fit 390×844 and 834×1194 without horizontal overflow. |

Endpoint mapping: list users `GET /auth/users`; create/list/revoke invites `POST /auth/invites`, `GET /auth/invites`, `POST /auth/invites/:id/revoke`; reset link `POST /auth/users/:id/password-reset-link`; disable/enable `POST /auth/users/:id/disable` and `/enable`; role change `POST /auth/users/:id/role`. The user and invite controls appear together on `/admin/users`.
