---
id: S-470
title: Reachability-safe GC and independently trusted provenance repair
persona: solo-developer
area: platform-core
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [cli]
---

## Goal

Ensure platform garbage collection only removes unreachable artifacts without endangering live running host roots or rollback snapshots, fails closed on unsafe filesystem metadata or escapes, serializes deterministically under an exclusive lock, and ensures mutating provenance repair (`doctor --fix`) only rebinds lock entries after independent identity, SHA-256, and trusted Ed25519 signature verification.

## Prerequisites

- A managed platform root with version history, active `current` symlink, rollback snapshot metadata, and optional running host process.
- Trusted Ed25519 Registry verification key configured for provenance repair verification.

## Steps

| # | Action | Expected |
|---|---|---|
| S-470.1 | Perform `A → B` (while the host process is still running from `A`) → interrupted `C` stage, then run GC, recovery, and rollback to `A` | GC removes only unreachable residue from interrupted `C` while preserving both the live running executable root `A`, the active root `B`, and the rollback snapshot metadata; subsequent recovery and rollback to `A` succeed cleanly. |
| S-470.2 | Introduce corrupt GC/receipt metadata, a symlink pointing outside the managed platform root, and an object entry outside the managed root, then run GC | GC fails closed with structured diagnostics without following symlinks outside the managed root or deleting any external or active file. |
| S-470.3 | Run GC with `--dry-run`, inspect counts, and attempt concurrent GC alongside `update` or `rollback` | `--dry-run` produces deterministic `selected`, `deleted` (`0`), `skipped`, and `failed` counts without mutating disk state. Real GC reports accurate `selected/deleted/skipped/failed` counts and acquires an exclusive lock that serializes cleanly against `update` and `rollback`. |
| S-470.4 | Run mutating `kb-create doctor --fix` against a lock entry with missing or drifted provenance metadata for both an independently verified artifact (matching package identity, SHA-256, and trusted Ed25519 signature) and an unverified or tampered artifact | Only the entry with independently verified identity, SHA-256, and trusted Ed25519 signature is rebound; any unverified, mismatched, or unsigned artifact fails closed and is left untouched. |

## Pass criteria

- Running executable roots and rollback snapshots survive GC after interrupted updates.
- Corrupt metadata, symlink escapes, and out-of-root objects fail closed with zero destructive side effects.
- `--dry-run` is deterministic and non-mutating, counts match disk outcomes, and exclusive locking prevents races with `update` and `rollback`.
- `doctor --fix` never rebinds provenance without independent identity, SHA-256, and trusted Ed25519 signature verification.

## Dependencies

- [S-468](S-468-zero-flag-update-and-restart-resilience.md) defines zero-flag update and Ed25519 Registry provenance trust rules.
- [S-343](S-343-marketplace-lock-provenance-preservation.md) defines Marketplace Registry provenance lock validation.
