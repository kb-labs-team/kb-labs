---
id: S-435
title: Marketplace — unified flat kb marketplace <action> CLI cutover preserving kb hub and kb scaffold
persona: solo-developer
area: marketplace
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api]
---

## Goal

Consolidate all consumer, operator, and admin package/adapter commands into one flat `kb marketplace <action>` namespace sharing the exact server contracts with Studio, cleanly separating `link`/`unlink` from `install`/`remove` and `slots` from `list --kind adapter`, removing legacy `kb adapter *` and `kb marketplace plugins *` groups with zero stale claims, while preserving `kb hub` (`plugins/marketplace-registry`) and `kb scaffold`.

## Prerequisites

- [ ] Built workspace CLI (`kb`) with Gateway/Host/Marketplace API running and a registered Project A plus an unregistered temp directory.
- [ ] A local plugin fixture, a Registry plugin (`@kb-labs/agents` / `@kb-labs/commit`), and a platform adapter fixture.

## Steps

| # | Action | Expected |
|---|---|---|
| S-435.1 | Run `kb marketplace search`, `kb marketplace info @kb-labs/agents`, `kb marketplace list`, `kb marketplace install`, `kb marketplace update`, `kb marketplace remove`, `kb marketplace enable`, `kb marketplace disable`, `kb marketplace sync`, and `kb marketplace doctor` (both human and `--json`, non-interactive per `S-215`) | All commands run through the shared server contracts with one JSON envelope on stdout and diagnostics on stderr. `info` and `install` output real artifact facts without hiding broad wildcards like `**/*`, resolve the live Studio URL dynamically, print declared routes accurately (e.g. `Open in Studio /p/agent`, `Settings /p/agent?view=settings`), and honor `--scope`, `--dry-run`, `--replace`, `--external`, `--auto-enable`, and secret `--token`. |
| S-435.2 | Run `kb marketplace link ./local-plugin --external --json` and `kb marketplace unlink <pkg> --json` in `local` topology; separately run `kb marketplace install @kb-labs/commit` (without `--scope`) from an unregistered directory outside any project | `link`/`unlink` manage local linked registrations via `/packages/link` and `/packages/unlink` separately from pin `remove`. Running a project-scoped install outside a registered project fails with actionable `--scope` guidance instead of silently falling back to `platform` scope. |
| S-435.3 | Run `kb marketplace slots --json`, `kb marketplace list --kind adapter --json`, `kb marketplace bind <slot> <adapter>`, and `kb marketplace unbind <slot>` | `kb marketplace slots` returns effective bindings, defaults, and runtime state (distinct from `list --kind adapter`'s `{ packages }` inventory). `bind` and `unbind` manage platform adapter slots honoring active/staged safety checks. |
| S-435.4 | Run `kb marketplace trust list`, `kb marketplace trust grant <pkg> [--dev-path]`, `kb marketplace trust revoke <pkg>`, and `kb marketplace sources list|add|remove`; also install an untrusted local plugin via CLI | CLI trust and source commands mirror Studio's `Sources & Trust` state. Installing or linking an untrusted plugin prints a calm, developer-friendly explanation naming the exact `kb marketplace trust grant` command (never a cryptic crash). |
| S-435.5 | Invoke removed legacy commands (`kb adapter list`, `kb marketplace plugins list`, `kb marketplace plugins add`, `kb marketplace plugins remove`, `kb marketplace uninstall`), then verify `kb hub --help` and `kb scaffold run plugin --help`, and run `qa cases validate` + `kb-journey audit --fail-on-stale --fail-on-unused-steps` | Removed legacy groups fail cleanly as unknown commands (no legacy aliases remain). `kb hub` (`publish`, `access`, `version`, `disable`, `auth`) and `kb scaffold run plugin` remain intact. Case validation and Journey audit report zero stale claims and zero unused steps across migrated suites, error catalogs, Go diagnostics, and docs. |

## Pass criteria

Operators use one consistent `kb marketplace <action>` CLI with exact semantics for `link`/`unlink`, `install`/`remove`, `slots`/`bind`/`unbind`, `trust`, and `sources`, zero silent platform fallback, intact `kb hub` and `kb scaffold`, and zero stale legacy references across the repository.
