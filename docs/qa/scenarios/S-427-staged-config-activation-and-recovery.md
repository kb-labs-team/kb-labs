---
id: S-427
title: Platform — isolate staged config revisions and roll back automatically on failed restart
persona: team-admin
area: config
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api, cli]
---

## User value

As a platform administrator changing adapter configuration on a
launcher-supervised installation, pending edits never leak into running or newly
spawned processes before I activate them, and a broken configuration that fails
startup automatically rolls back to the last confirmed working revision with
clear diagnostics.

## Prerequisites

- [ ] A `kb-create`-supervised installation running healthy on confirmed config revision `r1`.
- [ ] Ability to save multiple staged adapter configuration changes before restarting.
- [ ] A syntactically valid staged adapter option that causes `kb-host` startup or `/ready` verification to fail.

## Steps

| # | Action | Expected |
|---|---|---|
| S-427.1 | Save staged adapter change `r2` and then `r3` via Studio without restarting `kb-host`, then run a new CLI command or spawn a new `kb-project-runtime` process. | Staged changes reside in the pending candidate revision while active `kb.config.jsonc` remains on confirmed `last-known-good` revision `r1`. Neither the running host nor newly spawned CLI/`kb-project-runtime` processes observe `r2` or `r3` until activation. |
| S-427.2 | Make staged revision `r3` fail `kb-host` startup or `/ready` within deadline (even though `r2` was also saved after `r1`), trigger async restart from Studio, and wait for reconnection. | `kb-create` activates `r3`, detects startup/`/ready` failure, automatically restores confirmed `last-known-good` `r1` (not the intermediate unconfirmed `r2`), restarts `kb-host` back to healthy, and records durable operation status `rolled-back` with sanitized failure diagnostics. Studio reconnects to `r1` and shows a clear rollback banner explaining why `r3` was reverted. |
| S-427.3 | Simulate a failure where restoring `last-known-good` or restarting the restored host also fails to reach healthy state. | Launcher records durable operation status `failed` (never falsely reporting `succeeded` or `rolled-back`) with exact `kb-create doctor` offline recovery guidance and no leaked secret values. |
| S-427.4 | Trigger a staged platform update (ADR-0053) concurrently with staged config activation/restart. | Both operations serialize on the shared launcher lifecycle lock without corrupting `kb.config.jsonc`, staged revision state, or active version pointers; the blocked request receives a typed conflict response (`KB_OPERATION_IN_PROGRESS`). |

## Dependencies

- [ADR-0066](../../adr/0066-staged-adapter-config-and-async-host-restart.md) defines desired vs. active revisions, config-only rollback, and lifecycle lock serialization.
- [S-023](S-023-platform-update.md), [S-419](S-419-studio-admin-adapter-configuration.md), and [S-426](S-426-managed-async-host-restart.md) cover updates, adapter editing, and async host restart.
