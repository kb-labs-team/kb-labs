---
id: S-340
title: Registry — protect share credentials and private downloads
persona: plugin-author
area: marketplace
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [api]
---

## User value

Registry share links are difficult to guess, and a private package download is
authorized against the current Registry entry at the moment the bytes are read.

## Preconditions

- [ ] A Registry is connected to its State Daemon cache and package storage.
- [ ] An owner can create a share link for a private package; a test fixture can change package access while a download request is in flight.

## Steps

| # | Action | Expected |
|---|---|---|
| S-340.1 | As the owner, create share links for a private package and inspect the returned credentials, cache keys, and a token resolution for the package | Each new credential is `kbrt_` followed by 43 URL-safe characters derived from 32 random bytes. The cache stores it under a SHA-256 digest key without the raw credential. A valid new token resolves to its package; a previously issued 32-hex token still resolves from its legacy cache entry; malformed tokens and digest-key strings are rejected before cache lookup. |
| S-340.2 | Start an authorized private tarball request, then change the Registry entry so the caller is no longer authorized before the tarball bytes are read | The download returns HTTP 404 with `VERSION_NOT_FOUND`. Registry reads no tarball bytes and does not increment install statistics. Access is checked against the same freshly loaded Registry entry used for the download. |

## Source

Share credentials are bearer secrets and need cryptographically secure entropy.
Tarball authorization must be enforced inside the Registry service that reads
the bytes so a concurrent access change cannot reuse an earlier route check.
