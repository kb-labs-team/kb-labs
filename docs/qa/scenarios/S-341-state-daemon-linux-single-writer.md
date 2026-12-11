---
id: S-341
title: Linux StateDaemon keeps one durable journal writer
persona: platform-team
area: platform
priority: P1
status: planned
release: false
modes: [local]
surfaces: [cli]
---

## Goal

A platform operator can run a standalone Linux StateDaemon on a persistent
volume, prevent concurrent journal writers, and recover the stored values after
the owning container is killed and recreated.

## Prerequisites

- [ ] A Linux host with the StateDaemon container image and a persistent mounted
      directory.
- [ ] `KB_STATE_DAEMON_DATA_ROOT` points to that mounted directory.

## Steps

| # | Action | Expected |
|---|---|---|
| S-341.1 | Start a StateDaemon container with the persistent root, write an unexpired value, then start a second StateDaemon container against the same root | The second container remains unready while the first daemon holds the journal lock; only the first daemon serves requests and writes to the journal. |
| S-341.2 | Kill the owning container without a graceful shutdown, then let a replacement using the same persistent root acquire the lock and read the value | The replacement daemon acquires the writer lock automatically and returns the original value. It does not require deleting lock files left by the killed process. |
| S-341.3 | Leave a legacy PID lock or reclaim marker in the persistent root, then start the flock-based daemon | Startup fails with a diagnostic that identifies the legacy marker and leaves that marker unchanged for offline operator review. |
