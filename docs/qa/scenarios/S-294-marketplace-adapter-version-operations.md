---
id: S-294
title: Repeat and bump a marketplace adapter install
persona: solo-developer
area: platform-core
priority: P1
status: planned
release: false
modes: [local]
surfaces: [cli]
---

## User value

A platform owner can safely repeat an adapter installation or explicitly move to a different exact version.

## Preconditions

- [ ] The installed platform has a marketplace source with two versions of the same adapter package.

## Steps

| # | Action | Expected |
|---|---|---|
| S-294.1 | Install the same adapter version again | The operation is a no-op and preserves the existing lock entry and installed package. |
| S-294.2 | Install a different adapter version over the installed version | The operation reports an explicit version bump and updates the exact version and provenance in the lock. |
| S-294.3 | In the platform workspace, link a local adapter package with `kb marketplace plugins add --scope platform --link <path>`, list it, then remove it with `kb marketplace plugins remove --scope platform <adapter-id>` | The lock records the adapter as a local link with its workspace-relative path; listing resolves its manifest, and removal drops the lock entry without deleting or changing the linked package. |
