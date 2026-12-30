---
id: S-468
title: Zero-flag platform update, Registry provenance preservation, PEM canonicalization, and wire-level credential isolation
persona: solo-developer
area: platform-core
priority: P0
status: active
release: true
modes: [local, secured]
surfaces: [cli, api]
---

## Goal

Guarantee that bare `kb-create update` commands preserve Ed25519-signed Marketplace Registry plugins and provenance across channel transitions with zero manual registry or source flags, canonicalize Ed25519 SPKI PEM fingerprints strictly while accepting the four historical read-only lock variants, honor explicit `KB_CREATE_REGISTRY` / `RegistryOverride` precedence over ambient npm environment variables, and enforce path-segment-bounded credential isolation with zero secret leakage across wire traffic, logs, receipts, and JSON error envelopes.

## Prerequisites

- An installed `stable` platform root with live `state/kb.config.jsonc` referencing Ed25519-signed Registry plugins and npm adapters.
- Accessible `stable` and `canary` release indices (and local instrumented HTTP endpoints for wire-level verification when running the automated suite).

## Steps

| # | Action | Expected |
|---|---|---|
| S-468.1 | On an installed `stable` platform with Ed25519-signed Registry plugins in live `state/kb.config.jsonc` and npm adapters, run bare `kb-create update --platform-channel canary --json` with zero `--index`, `--registry`, or `--marketplace-*` flags and a cold `pnpm` store | `kb-create` refreshes the release index, preserves the configured Registry source and signed plugins intact in `marketplace.lock`, resolves the `canary` `packageRegistry` automatically, and completes cleanly (`ok: true`, exit `0`). |
| S-468.2 | Test `marketplace.lock` Ed25519 SPKI public key verification across all four historical PEM encodings (`LF+\n`, `LF-no-NL`, `CRLF+\r\n`, `CRLF-no-NL`), then test malformed, multi-block, private-key, and non-Ed25519 PEM inputs, a wrong Ed25519 signing key, and an `update → rollback` cycle | All four historical encodings canonicalize to the same `sha256-` fingerprint and match the preserved lock entry. Malformed, multi-block, private-key, and non-Ed25519 inputs fail closed before staging. A mismatched Ed25519 key fails closed with `reason: "REGISTRY_KEY_MISMATCH"`, naming the exact `packageId` and redacted configured sources. `update → rollback` keeps legacy lock entries readable. |
| S-468.3 | Execute a full `stable → canary → rollback → stable` round-trip on a cold `pnpm` store without manual registry flags | Each transition resolves its channel's registry automatically from the release index / receipt without `--registry` or `--marketplace-*` flags; receipts record `ResolvedRegistry` cleanly and active versions and symlinks match each step. |
| S-468.4 | Configure an intentional enterprise mirror (`RegistryOverride`), run compatible updates, set explicit `KB_CREATE_REGISTRY`, and also run with ambient `npm_config_registry` and `NPM_CONFIG_REGISTRY` (such as injected by `pnpm exec`) against instrumented HTTP endpoints | `RegistryOverride` survives compatible updates (and legacy custom URLs are preserved while `https://registry.npmjs.org` and `https://npm.kblabs.ru` are classified as channel-managed). Explicit `KB_CREATE_REGISTRY` overrides the channel default. Ambient `npm_config_registry` and `NPM_CONFIG_REGISTRY` do not hijack resolution, confirmed by request logs on the instrumented HTTP endpoints. |
| S-468.5 | Inject unique credential sentinels into env vars, config, and Registry URLs, and route metadata/tarball requests across `/registry/private`, `/registry/private-other`, and `30x` redirects between them | Unique credential sentinels never appear in `stdout`, `stderr`, JSON envelopes, logs, receipts, or error details. Path-segment boundary matching ensures credentials scoped to `/registry/private` are never transmitted to `/registry/private-other` on primary requests or across `30x` redirects. |
| S-468.6 | Trigger an unauthorized Registry source mutation, remove the required Registry source, or configure ambiguous Registry sources matching the same package, then run `kb-create update --json` | Each case fails closed before staging or activation (`REGISTRY_SOURCE_MISSING` or `REGISTRY_SOURCE_AMBIGUOUS`, or unauthorized source error), leaving the active receipt, `current` symlink, and `marketplace.lock` unchanged. |
| S-468.7 | Against a real `services/host/app` host with concurrent `reloading`, `stopping` (with active resources), and `failed` project runtimes, exercise leased restart (`POST /v1/drain`, `GET /v1/active-work`, `POST /v1/shutdown`, `POST /v1/undrain`), concurrent drain collision, drain TTL expiration, `/v1/shutdown` timeout without `200 OK`, unverified process identity, and `kb-create restart --interrupt` across both synchronous and async restart paths | `POST /v1/drain` grants a single-owner 30s lease and rejects concurrent callers with `409 Conflict`. `GET /v1/active-work` completes within a single global `1500ms` deadline, never skips `stopping`, never awaits `awaitReady`, omits `failed` only when `process === null && cleanupCompleted === true`, and returns deterministic `project-runtime-*` items. `POST /v1/shutdown` cancels the TTL timer and returns `200 OK` only for the active owner (`409` otherwise). Without `200 OK` from `/v1/shutdown` and without `--interrupt`, the client never escalates OS signals, attempts best-effort idempotent `POST /v1/undrain`, and fails closed with `KB_HOST_CONTROL_TIMEOUT` / `KB_HOST_CONTROL_UNAVAILABLE`. Active/indeterminate work without `--interrupt` fails closed with `KB_HOST_ACTIVE_WORK`. Unverified process identity fails closed with `KB_HOST_IDENTITY_UNVERIFIED` without sending any signal. `restart --interrupt` activates the staged version. |
| S-468.8 | Run `kb-create install`, `kb-create apply`, and `kb-create update` with insufficient free disk space across shared mount points (`platformRoot`, `os.TempDir()`, and `pnpm` store), across distinct mount points, and on a filesystem reporting unknown/zero capacity | Per-volume disk preflight deduplicates shared mount points and sums requirements once per volume before staging. Insufficient space fails closed with `KB_INSTALL_DISK_INSUFFICIENT` reporting the volume path, measured MiB, and required MiB, with zero implicit garbage collection. Unknown/zero filesystem capacity emits a structured warning and proceeds under transactional `ENOSPC` rollback protection. |
| S-468.9 | Point `marketplace.lock` entries at an unreachable loopback URL (`127.0.0.1:<port>`, `localhost`, or `[::1]`) covering a valid cached archive, a missing archive, and a corrupted archive, then run read-only `kb-create doctor --json` | `kb-create doctor` classifies each entry accurately as `valid-cached-archive`, `missing-archive`, or `integrity-mismatch` in human and `--json` output, sends zero credentials or `Authorization` headers to loopback, and leaves `marketplace.lock` and the archive cache completely unchanged. |
| S-468.10 | Run a mixed Registry + npm marketplace bootstrap with cold `pnpm` store, then simulate failures and hard `SIGKILL` crashes in `staging`, `activating`, `committed`, and `rolling-back` states of `state/installer-tx.json` followed by fresh recovery (and a second idempotent recovery pass) | `MarketplaceService` pre-materializes all direct and transitive tarballs via scoped authenticated fetches into `platformRuntimeCacheRoot/marketplace/packages/<sha256>.tgz`, executes a single isolated `--offline` `pnpm` pass (`npm_config_offline=true`, `blockExoticSubdeps=true`, `ignore-scripts=true`, `/dev/null` user/global config, cleared `NPM_TOKEN`/`NODE_AUTH_TOKEN`), and verifies the full dependency graph, origin, SRI `integrity`, and peer constraints. Atomic `flock` + `fsync` + rename + dir `fsync` `state/installer-tx.json` recovery removes incomplete staging (`staging`), restores previous active state (`activating`), preserves committed install and cleans stale staging (`committed`), and completes rollback to `previousVersionRoot` (`rolling-back`) idempotently on repeated runs. |
| S-468.11 | Run a long-running marketplace bootstrap under `kb-create` with `--json` while draining `stderr` and `stdout` concurrently | `tools/clikit/toolchain` streams redacted `kb.marketplace.bootstrap-progress/v1` NDJSON events to `stderr` live during execution (first event `<= 2s`, max silence `<= 15s`, `5s` heartbeat), while `stdout` contains exactly one valid JSON envelope. |

## Pass criteria

- Bare `kb-create update --platform-channel canary --json` completes with zero manual registry or marketplace flags on a cold `pnpm` store while preserving Ed25519-signed Registry plugins.
- Strict Ed25519 SPKI PEM canonicalization matches all four historical encodings and rejects malformed, multi-block, private-key, non-Ed25519, and mismatched keys with exact machine-readable reason codes.
- `stable → canary → rollback → stable` resolves channel registries automatically, `RegistryOverride` survives compatible updates, `KB_CREATE_REGISTRY` wins over channel defaults, and ambient `npm_config_registry`/`NPM_CONFIG_REGISTRY` are ignored.
- Wire-level tests prove path-segment boundary credential isolation across primary requests and `30x` redirects and zero credential sentinel leakage across all output surfaces.
- Missing, ambiguous, or mutated Registry sources fail closed before staging or activation without modifying active installation state.

## Dependencies

- [S-052](S-052-platform-channels.md) defines channel install/update/rollback behavior and explicit `--marketplace-source-mode`.
- [S-343](S-343-marketplace-lock-provenance-preservation.md) defines Marketplace Registry provenance preservation and reason codes.
- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md) governs case-first TDD.
