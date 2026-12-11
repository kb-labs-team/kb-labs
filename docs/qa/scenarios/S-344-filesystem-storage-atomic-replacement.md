---
id: S-344
title: Filesystem storage atomically replaces file contents
persona: plugin-author
area: platform-core
priority: P1
status: active
release: false
modes: [local]
surfaces: [api]
---

## Goal

A plugin author can replace a stored file without exposing a partial value. A
successful write is fsynced before it resolves, and a failed publication leaves
the previously stored file intact.

## Prerequisites

- [ ] `@kb-labs/adapters-fs` is available to the plugin.
- [ ] A temporary directory is configured as the adapter storage root.

## Steps

| # | Action | Expected |
|---|---|---|
| S-344.1 | Write an initial value, then replace it while the final rename is forced to fail | The replacement rejects, reading the path returns the complete initial value, and no temporary file remains in the storage directory. |
| S-344.2 | Replace an existing file successfully and read it after `write` resolves | The read returns the complete new value, existing permission bits are preserved, and the adapter publishes the fsynced temporary file with a same-directory rename. |
| S-344.3 | Write and read a valid filename close to the filesystem's per-name length limit | The write succeeds and returns the complete value; temporary naming does not make the target filename exceed that limit. |
