---
id: S-433
title: Marketplace — fail-closed Untrusted isolation, Developer Trust Gate, and authoritative PermissionDiffGate
persona: team-admin
area: security
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api, cli]
---

## Goal

Track provenance, integrity, authenticity, and execution approval separately; store admin trust grants outside editable project `marketplace.lock`; fail closed when container isolation is unavailable (`ADR-0061`, `S-244.4`); block untrusted Studio UI before Module Federation and untrusted adapters before dynamic import; provide a calm, reassuring **Trust required** gate for developers and admins; and enforce an authoritative server-side `PermissionDiffGate` for installs and updates.

## Prerequisites

- [ ] A valid local side-loaded plugin (`.tgz` or directory with both backend command and Studio UI remote, declaring broad permissions including `**/*`) and a local side-loaded adapter.
- [ ] Two test environments: one with container isolation available, and one in `local` topology without Docker/container isolation.
- [ ] Users with `marketplace:trust` (or `*`) and without `marketplace:trust` (`project-admin` with `plugins:write` only).

## Steps

| # | Action | Expected |
|---|---|---|
| S-433.1 | Install an unsigned local plugin (directory, `.tgz`, or npm) via Studio `Install…` or `kb marketplace install ./my-plugin` and inspect the lock entry and platform trust store | Package records `origin` (`local` / `npm`), `artifactSha256`, `signatureStatus: "not-applicable"` (or `"unsigned"`), and `executionApproved: false` (`Untrusted`). Admin trust grant records live in protected platform state outside editable project `.kb/marketplace.lock`. |
| S-433.2 | Attempt to execute the `Untrusted` plugin's backend command (a) when container isolation is available, and (b) when container isolation is unavailable (`local` without Docker); separately attempt to activate an `Untrusted` platform adapter | With container isolation available, backend executes strictly inside a confirmed `--read-only --cap-drop=ALL` container without host `shell` or secrets. Without container isolation, backend fails closed (`ADR-0061`, `S-244.4`) with a calm explanation and exact trust command. Untrusted adapters are blocked **before** dynamic module import in `adapter-manifest-loader.ts`. |
| S-433.3 | Open Studio with the `Untrusted` plugin installed, inspect `/api/v1/studio/registry`, context panels, attention contributions, direct `remoteEntry.js` / chunk requests, Marketplace `Discover`, `Installed`, sidebar, and the plugin's **Marketplace** detail page | Server excludes the `Untrusted` plugin from all executable remotes, context panels, attention contributions, `remoteEntry.js`, and chunk routes (`403` / omitted). **Discover** cards replace the green `Installed` dot with an amber shield + `Trust required` / `Review required` and suppress `Open`. **Installed** rows display a quiet, borderless right-aligned `Trust required` / `Review required` status in the trailing column (aligned before the toggle switch, without repeating section scope/source or piling inline `Settings` buttons — `Settings` lives in `···`), plus a calm neutral summary bar (`N packages paused — trust required`) with a 1-click `Show only these` / `Show all` toggle (hidden when 0 packages need trust). The Marketplace sidebar shows a subtle amber pending-trust count pill on `Installed` (hidden when 0). On the package detail page, safe static metadata renders alongside a calm **Trust required** gate (not a red crash screen) explaining *why* execution is paused (source/path, `sha256`, container-isolation status, grouped permissions without hiding wildcards such as `**/*`), and the right inspector `Status` displays amber `Paused · Trust required` / `Paused · Review required` instead of green `Installed · Platform`. Trusted packages emit zero extra trust noise. |
| S-433.4 | As a user without `marketplace:trust`, inspect the Trust Gate; then as `platform-admin` / `local-admin` click **`Trust this version`** (and on a `local --link` plugin test **`Trust live dev path`**), execute backend & Studio UI, and finally click **`Revoke trust`** | Caller without `marketplace:trust` sees read-only admin guidance and copyable `kb marketplace info <pkg>`. **`Trust this version`** creates a grant pinned to `(canonicalId, kind, version, artifactSha256, source, keyId, scope, permissionsFingerprint)` and unlocks backend + Studio UI. Trust grants enforce authoritative installed/catalog permissions (forged overrides return `409`; pre-pinning an uninstalled package without explicit `permissions` or `permissionsFingerprint` returns `400`). In `secured` topology, missing `GATEWAY_INTERNAL_SECRET` fails closed with `503`. **`Trust live dev path`** (available only in `local` topology for `--link`) clearly explains mutable local code and mirrors `kb marketplace trust grant <pkg> --dev-path`. **`Revoke trust`** invalidates the grant, removes remotes, and prompts Studio reload. |
| S-433.5 | Modify the pinned side-loaded plugin's tarball/content (`artifactSha256` change), bump its `version`, or expand its declared permissions, then attempt to run it | The prior pinned grant is automatically invalidated upon digest, version, or `permissionsFingerprint` drift; the package returns to `Review required` (`Untrusted`) and both backend and Studio UI pause until re-approved. |
| S-433.6 | Trigger an install or update whose target artifact expands permissions relative to the installed pin in both Studio and CLI (`--yes` without `--approve-permissions`), then cancel once and approve once | Both Studio and CLI use the shared server pipeline `resolve → inspect exact artifact → permission diff → approve (bound to project, source, targetDigest, permissionsFingerprint) → revalidate → apply`. Permission expansion blocks apply until explicitly approved; cancel leaves lock untouched; CLI `--yes` never implies `--approve-permissions` or `--trust`. |

## Pass criteria

Untrusted packages cannot bypass container isolation or load executable Studio JS/adapter code before explicit trust, admin grants stay tamper-resistant outside project lockfiles, drift revokes trust automatically, the Trust Gate reassures developers with exact next steps, and server-side `PermissionDiffGate` protects every install and update.
