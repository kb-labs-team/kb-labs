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
| S-343.4 | Supply Ed25519 SPKI public key PEMs in each of the four historical encodings (`LF+\n`, `LF-no-NL`, `CRLF+\r\n`, `CRLF-no-NL`), then supply malformed, multi-block, private-key, and non-Ed25519 PEM inputs, and run `update → rollback` against a legacy lock | All four historical encodings canonicalize to the identical `sha256-` key fingerprint and match preserved lock entries. Malformed, multi-block, private-key, and non-Ed25519 inputs fail closed before staging or activation. `update → rollback` keeps legacy lock entries readable. |
| S-343.5 | Trigger missing source, wrong signing key, ambiguous matching sources, unsupported provenance, or unavailable archive during update, and follow a `30x` redirect from `/registry/private` to `/registry/private-other` | Update fails closed with machine-readable `reason` (`REGISTRY_SOURCE_MISSING`, `REGISTRY_KEY_MISMATCH`, `REGISTRY_SOURCE_AMBIGUOUS`, `REGISTRY_PROVENANCE_UNSUPPORTED`, or `REGISTRY_ARCHIVE_UNAVAILABLE`), includes `packageId` and a redacted source list without credentials, and strips `Authorization` headers across path-segment boundaries on `30x` redirects. |

## Source

Platform updates rewrite the lock file, so they must preserve Marketplace trust
metadata byte-for-byte. The lock reader must reject malformed Registry origins,
channels, fingerprints, and provenance attached to entries owned by another
source. Legacy Marketplace entries without these newer fields remain readable.
