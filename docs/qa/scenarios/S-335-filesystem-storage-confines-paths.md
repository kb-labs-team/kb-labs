---
id: S-335
title: Filesystem storage confines paths to its configured root
persona: plugin-author
area: platform-core
priority: P1
status: active
release: false
modes: [local]
surfaces: [api]
---

## Goal

A plugin using the built-in filesystem storage adapter can address files beneath
its configured storage root without allowing a path to escape into a sibling
directory whose name shares the root's prefix.

## Prerequisites

- [ ] `@kb-labs/adapters-fs` is available to the plugin.
- [ ] A temporary directory contains sibling directories `storage` and `storage-evil`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-335.1 | Create the filesystem storage adapter with `baseDir` set to the absolute path of `storage`, then call `write('../storage-evil/escape.txt', Buffer.from('outside'))` | The call rejects with `Path traversal detected`; no `escape.txt` file is created in `storage-evil`. |
