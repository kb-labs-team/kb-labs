---
id: S-292
title: Install an adapter into the platform from the marketplace
persona: solo-developer
area: platform-core
priority: P1
status: planned
release: true
modes: [local]
surfaces: [cli, agent]
---

## User value

A platform owner can install an adapter package from the marketplace into the installed platform with a pinned version and recorded source provenance.

## Preconditions

- [ ] The installed platform is configured with a marketplace source that contains the adapter package.

## Steps

| # | Action | Expected |
|---|---|---|
| S-292.1 | Run `kb marketplace install @kb-labs/adapters-vibeproxy --scope platform` | The install result identifies `@kb-labs/adapters-vibeproxy` as an adapter and reports its resolved version. The installed platform lock records the same package identity and exact version, plus integrity and marketplace source provenance. |

