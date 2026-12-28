---
id: S-024
title: Platform — rollback to a V2 snapshot
persona: solo-developer
area: platform-core
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [cli]
---

## Goal

Restore a known V2 snapshot after a bad update without recalculating an old
plan or manually editing generated configuration.

## Steps

| # | Action | Expected |
|---|---|---|
| S-024.1 | Update a running N host to N+1 and record the snapshot ID returned by update | The immutable recovery snapshot captures version N before the atomic switch in the install-root `installer/snapshots/` record store; it survives version-root pruning. Update leaves the host running N and reports the pending restart. |
| S-024.2 | `kb-create rollback --platform-root "$PLATFORM_ROOT" --snapshot SNAPSHOT_ID --yes --json` | JSON result includes the restored snapshot and log path, restores N as the installed and running version, and reports the services it starts. Rollback leaves the user shim path, link identity, and bytes unchanged; the shim continues through `current` to the restored version's CLI. |
| S-024.3 | Inspect the receipt, generated config and `kb-create status --json`; run `kb project list --json` from the existing project using the session saved before update, compare the installation-secret fingerprints, then sign in again as the existing administrator | The host and receipt return to N, the generated config bytes exactly match their state before update, the private secret-state record remains shared and is not restored from the recovery snapshot, the protected core project command succeeds with `ok: true` and a `projects` array, installation-secret fingerprints match their pre-update values, and a fresh administrator login succeeds after rollback. |
| S-024.4 | Request a missing/unknown snapshot with `--yes --json` | Non-zero structured recovery error includes a hint; active install remains unchanged |
| S-024.5 | Run `kb-create doctor --platform-root "$PLATFORM_ROOT" --json` | The restored platform is reported healthy |
| S-024.6 | After update, restart the host and make the N+1 health check fail | The launcher automatically restores the last-healthy root (N), starts N, and returns `KB_UPDATE_HOST_NOT_HEALTHY` naming the restored version, recovery snapshot, and operation log. Status and doctor report healthy N and persistent data is intact. |
| S-024.7 | Update N→N+1, restart healthy, update N+1→N+2, restart healthy so N+1 is pruned, then roll back using the snapshot ID returned by the first update | Rollback reads its immutable snapshot from the install-root `installer/snapshots/` store, independent of version-root retention, restores N and its launcher-managed files, and reports a healthy running host. If the required sealed artifacts are unavailable, it refuses with a catalogued diagnostic naming the missing artifact and the exact next command. |
| S-024.8 | Pause a rollback of root A after its Gateway registration is published. Register an address for root B, then make A's activation fail and read the Gateway address index. | A's prior address is restored. The index retains B's newly registered address. |
| S-024.9 | With N still running and N+1 installed pending restart, roll back to an older snapshot whose host fails its readiness check. Run `kb-create status --platform-root "$PLATFORM_ROOT" --json` after the rollback error. | The installed receipt and generated config still belong to N+1. The host is running N at its previous address, and status still reports the pending restart. |
| S-024.10 | While rollback has stopped N and is preparing the target, run `kb-create start`, `kb-create stop`, and `kb-create restart` for the same installation. Then fail rollback. | Each concurrent command returns `KB_INSTALL_OPERATION_IN_PROGRESS`. The rollback can still restart N from its original tree and report the failure. |
| S-024.11 | With N+1 installed pending restart, let the N host child exit while its supervisor stays alive. Fail a rollback after it stops that supervisor, then run `kb-create status --platform-root "$PLATFORM_ROOT" --json`. | Rollback still reports the failure and restarts the last supervised version N. Status shows N running and N+1 installed with its restart still pending. |
| S-024.12 | Install version A, update to B (recording snapshot S_A in active `receipt.json`), run two failed updates to C creating newer snapshots S_B1 and S_B2, restart healthy so snapshot retention pruning runs, then run `kb-create rollback --yes --json`. | Snapshot retention pruning never deletes the rollback snapshot referenced by active `receipt.json` (or update metadata), regardless of newer failed-update snapshots. Rollback restores version A cleanly. |
| S-024.13 | Trigger automatic restart recovery both when the restored last-healthy version starts cleanly and when restoring or restarting it fails; run `kb-create rollback` while the previous version tree is still intact on disk; and load legacy `v2.123.0`/`v2.124.0` receipts without newer optional fields. | Automatic restart recovery reports truthful outcome details: when recovery succeeds it records `restoredHealthy: true`, `attemptedVersion`, and the exact target start error; when recovery or restarting the previous version fails it records `restoredHealthy: false` and never claims restoration succeeded. Rollback reuses an intact verified version tree on disk via atomic symlink swap and restart without network or `pnpm` calls (`< 10s`). Legacy receipts without optional additive fields decode cleanly. |

## Pass criteria

Rollback is receipt/snapshot based, preserves installation secrets, and never
uses an ambiguous “latest previous release” heuristic.

The project check uses a core CLI command because Commit is an optional
marketplace plugin, not a platform member (see the platform-members decision
in `docs/product/decisions.md`).
