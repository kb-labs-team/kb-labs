---
id: S-183
title: Studio — change a supported platform setting
persona: team-admin
area: studio
priority: P1
status: planned
release: false
modes: [secured]
surfaces: [studio, api]
---

## Goal

An administrator edits a supported platform setting in Studio, sees the saved
value after reload, and receives a field-level validation error without losing
the last valid value.

## Prerequisites

- [ ] An administrator and a member account in secured mode.
- [ ] A supported platform setting schema and Settings write API.

## Steps

| # | Action | Expected |
|---|---|---|
| S-183.1 | Open Studio **Administration → Platform settings** as an administrator | The page exposes editable fields only for the supported core settings `platform.execution.mode` and `platform.core.workflows.maxConcurrent`; adapter bindings and read-only platform status are not editable here. |
| S-183.2 | Set `platform.execution.mode` to `worker-pool`, save, reload Platform settings and inspect the saved value | Studio confirms the save and shows `worker-pool` after reload; subsequent plugin command execution uses the worker-pool backend. |
| S-183.3 | Set `platform.core.workflows.maxConcurrent` to `4`, save, and reload Platform settings | Studio confirms the save and shows `4` after reload; the workflow scheduler allows at most four concurrent workflow runs. |
| S-183.4 | Submit an invalid value such as `turbo` for `platform.execution.mode` | The field shows a validation error naming `platform.execution.mode`; the previously saved `worker-pool` value remains in storage and after reload. |
| S-183.5 | Sign in as a member without `platform-settings:write`, open personal Settings, then send a direct settings mutation request | Personal Settings offers no platform write control, and the mutation request is denied without changing either saved setting. |

## Pass criteria

Personal preferences remain available independently of platform permissions.
The platform editor and its write API remain planned. S-362 covers navigation
to existing administration tools.
