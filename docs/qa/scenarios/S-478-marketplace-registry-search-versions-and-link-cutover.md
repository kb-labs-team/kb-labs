---
id: S-478
title: Marketplace Registry — Search, version history, trust policy, and transactional link cutover
persona: developer
area: marketplace
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api, studio]
---

## Goal

Users discover packages across both installed inventories and a standalone Marketplace Registry, inspect honest version history (keeping `stableVersion` distinct from highest SemVer), safely update, downgrade, or replace a local link without losing source files or violating RBAC/trust rules, and publish external plugins built outside the platform monorepo.

## Prerequisites

- [ ] A configured standalone Marketplace Registry reachable from the platform and CLI (`https://api.kblabs.ru` or disposable test Registry).
- [ ] In secured mode, test accounts for `system:owner`, `project-admin`, `developer`, and `viewer`, plus a separate Hub publisher account (`registry-author` with `registry:publish`).

## Steps

| # | Action | Expected |
|---|---|---|
| S-478.1 | In Studio Marketplace on the **Installed** tab, search by localized/English display name, canonical ID, description, tags, publisher, source (`registry`/`local`), version, or `provides` across project and platform scopes | Results filter across all declared fields without losing `(scope, projectId, kind, identity)` when navigating into a package detail page or invoking mutations. |
| S-478.2 | Open the **Discover** tab when both project-scoped and platform-scoped packages are installed and a newer non-yanked `stable` version exists in the Registry | Both scopes are recognized as installed, and packages with a newer accessible non-yanked `stableVersion` channel pointer (kept distinct from highest SemVer) display an `Update available` indicator rather than a disabled `Installed` button. |
| S-478.3 | Open the **Versions** tab on both Registry and Installed package detail pages (including when the installed package originates from a deprecated, yanked, or historical release) | The view displays `installedVersion`, `stableVersion`, `channels`, and non-mutating semver-sorted `versions[]` with channel, status (`Active`/`Deprecated`/`Yanked`), `Installed` marker, `publishedAt`, `sizeBytes`, copyable SRI integrity, and `releaseNotes`, strictly filtered by caller visibility before returning any metadata. |
| S-478.4 | Invoke exact-version `RegistryInstallRequest` (`spec`, `allowDowngrade`, `replaceLink`, `expectedCurrentVersion`) across absence, upgrade, downgrade, same-version reinstall, integrity mismatch, local link, yanked target, invalid signature, and stale `expectedCurrentVersion` | Normal `update()` remains monotonic (`VERSION_NOT_HIGHER`); downgrade requires `allowDowngrade: true`; replacing a local link requires `replaceLink: true` and commits atomically inside the scope mutation lock while preserving local source files and `enabled` state (leaving the link operational on any staging error); stale `expectedCurrentVersion` returns `409`; `VERSION_YANKED`, `INTEGRITY_MISMATCH`, and `SIGNATURE_INVALID` always fail closed. |
| S-478.5 | Install (a) an official `@kb-labs/*` package with a valid Ed25519 signature, (b) an unsigned third-party package, and (c) a package carrying an invalid signature | Official packages require a valid Ed25519 signature; unsigned third-party packages install with verified SHA integrity and a visible `untrusted` status (`docs/product/decisions.md`); any invalid supplied signature fails closed with `SIGNATURE_INVALID`. |
| S-478.6 | In `secured` mode, attempt to access Marketplace as default `guest`/`viewer`/`developer` roles (no `marketplace:read`), then view version history and attempt install/update/downgrade as a separately granted `marketplace:read`-only auditor; finally attempt to replace or downgrade an `authProvider` adapter without `owner-reauthenticated` | Default `guest`/`viewer`/`developer` roles do not see Marketplace and `/marketplace/*` returns `403` (`S-431`, `docs/product/decisions.md`). A `marketplace:read`-only auditor sees read-only version history and receives `403 KB_AUTH_FORBIDDEN` on mutation requests. Auth-provider capability inspection runs for both existing and target packages before committing any mutation, enforces `owner-reauthenticated`, and preserves all prior artifacts, lock entries, config, and enabled state on rejection. |
| S-478.7 | Complete the clean-machine external author Journey (`tools/kb-journey/suites/`): scaffold standalone `@alice/demo` outside the platform, build and link via `kb marketplace link ./demo`, register a Hub publisher account, publish `1.0.0` and `1.1.0`, yank `1.0.0`, then run `kb marketplace install @alice/demo@1.1.0 --replace-link` | The published archive passes server-side non-executing inspection with zero `workspace:*` entries, `1.0.0` is blocked as `VERSION_YANKED` (even with `--replace-link`), `1.1.0` replaces the local link atomically while leaving local source files intact and recording `Untrusted` status (with Studio UI remote withheld until explicit `Trust this version` grant per `S-433`). After approval, `@alice/demo` executes in CLI and renders in Studio; a subsequent version change invalidates the previous grant. |
| S-478.8 | Outside the platform monorepo, run `kb scaffold run plugin demo --author alice` and `kb scaffold run adapter my-llm --author alice` (with and without `--out`), inspect the generated `package.json` and manifest, and test invalid, reserved (`kb-labs`, `kblabs`, `kb`, `core`, `sdk`, `official`, `system`, `admin`, `root`, `registry`, `marketplace`), `--mode in-workspace`, and conflicting `--scope` inputs | Default layout mode is `standalone` for both plugins and adapters (`--mode in-workspace` remains opt-in and rejects `--author`). Without `--out`, plugins default to `.kb/plugins/demo` and adapters to `adapters/my-llm`; `--out` overrides the directory. Valid canonical handles (`2–32` chars, lowercase `a-z0-9-`, starts with `a-z`, ends with `a-z0-9`, optional single leading `@` normalized) generate consistent `@alice/<name>` in `package.json` (with `"author": "alice"` and zero `workspace:*` dependencies; adapters also emit `"kb": { "adapter": { "manifest": "./dist/manifest.js" } }`), `src/manifest.ts`, and built `dist/manifest.json` so both plugins and adapters are linkable and publishable to the Hub Registry. Invalid, reserved, `--mode in-workspace`, and conflicting `--scope` inputs fail with actionable validation errors without writing files; omitting `--author` preserves `S-003.1`/`S-003.3` (`@kb-labs/demo`) unchanged. |
