---
id: S-343
title: Platform update — preserve Marketplace Registry provenance
persona: platform-owner
area: marketplace
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [cli]
---

## User value

A platform update keeps the Registry trust details attached to each installed
Marketplace plugin, and rejects malformed or misplaced provenance in the lock.

## Preconditions

- [ ] An installed Marketplace plugin has Registry provenance in `.kb/marketplace.lock`: Registry URL, `ordered` or `catalog` channel, and a `sha256-` signing-key fingerprint.
- [ ] A platform update can be run against a fixture installation; its active and resulting lock files can be inspected.

## Steps

| # | Action | Expected |
|---|---|---|
| S-343.1 | Run a platform update that rewrites the lock while carrying the installed Marketplace plugin forward | The resulting lock retains the exact Registry URL, channel, and signing-key fingerprint on the plugin entry. |
| S-343.2 | Change the Registry URL to a non-HTTP(S) URL, set an unsupported channel or malformed fingerprint, or attach Registry provenance to a platform/local entry; then run an operation that reads the lock | The lock is rejected with a validation error before the update proceeds; the existing installation and lock are left unchanged. |
| S-343.3 | Keep a valid `"source": "local"` entry without SRI `integrity` (or with an empty `integrity` string from an older lock) and a second `"source": "local"` entry whose linked directory no longer exists on disk, then run a platform update | The existing local entry is preserved without requiring SRI `integrity` (and empty `integrity` is omitted on write). The missing local entry is skipped with a clear warning instead of aborting the platform update. |

## Source

Platform updates rewrite the lock file, so they must preserve Marketplace trust
metadata byte-for-byte. The lock reader must reject malformed Registry origins,
channels, fingerprints, and provenance attached to entries owned by another
source. Legacy Marketplace entries without these newer fields remain readable.
