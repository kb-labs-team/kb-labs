---
id: S-330
title: Marketplace — invalid lock files fail closed
persona: solo-developer
area: platform-core
priority: P1
status: planned
release: false
modes: [local]
surfaces: [cli]
---

## Goal

A developer receives an actionable error when a Marketplace lock file is invalid, and Marketplace commands never treat that file as an empty lock.

## Steps

| # | Action | Expected |
|---|---|---|
| S-330.1 | Put malformed JSON in the registered project's `.kb/marketplace.lock`, then run `kb marketplace plugins list --scope project`, `kb marketplace plugins doctor --scope project`, `kb marketplace uninstall missing --scope project`, `kb marketplace update --scope project`, and `kb marketplace sync --scope project` | Each command exits non-zero with `KB_MARKETPLACE_LOCK_INVALID`, identifies the lock path and parse reason, and gives `kb marketplace sync --scope project` as the recovery command. No command reports an empty or successful result or mutates the invalid lock. |
| S-330.2 | Repeat S-330.1 with the platform `.kb/marketplace.lock` and `--scope platform` | Each command exits non-zero with `KB_MARKETPLACE_LOCK_INVALID`, identifies the platform lock path and parse reason, and gives `kb marketplace sync --scope platform` as the recovery command. No command reports an empty or successful result or mutates the invalid lock. |
