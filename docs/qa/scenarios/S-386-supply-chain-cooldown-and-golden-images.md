---
id: S-386
title: Supply-chain pnpm cooldown sync, static adapter manifest discovery, full integrity, and Golden Docker images
persona: platform-operator
area: platform
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api]
---

## Goal

Unify npm supply-chain cooldown and hardening policy across the monorepo, `extension-store`, and `kb-create`; eliminate arbitrary code execution during Marketplace adapter manifest caching; hash deterministic package contents for integrity; track `auditConfig.ignoreCves`; expand CI security coverage; and define digest-ready Golden Docker runtime/sandbox base images (`ADR-0061`).

## Prerequisites

- [ ] Node.js 24, Go toolchain (when available offline), and repository CI scripts.

## Steps

| # | Action | Expected |
|---|---|---|
| S-386.1 | Run `node scripts/ci/sync-pnpm-security-policy.mjs --check` against `pnpm-workspace.yaml`, `core/extension-store/src/pnpm-installer.ts`, and `tools/kb-create/v2/artifacts/pnpm.go`; run `kb-create update` against an older `pnpm-workspace.yaml` missing cooldown keys. | All three enforce `minimumReleaseAge: 10080`, `strictDepBuilds: true`, `blockExoticSubdeps: true`, and canonical hardening settings (`--ignore-scripts` and `trustPolicy: no-downgrade` for synthetic installs). `mergeNativeBuildPolicy` backfills missing hardening keys during `kb-create update`. |
| S-386.2 | Run `detectKind`, `resolveId`, `afterInstall`, and `cacheManifest` on an adapter with executable side effects in `dist/index.js` (plus oversized/deeply nested/decoy template-literal manifests); tamper with files outside `dist/` or throw a read error during `DiscoveryManager.checkIntegrity`; add an untracked or expired entry to `auditConfig.ignoreCves`. | `AdapterStrategy` and `cacheManifest` use bounded static parsing (`<= 2 MiB`, `MAX_DEPTH=32`, `${...}` depth tracking, safe JSON reviver) with zero `await import(...)`. Whole-package `computePackageIntegrity` (`file:` + `symlink:` entries outside `node_modules`/`.git`) matches across `core/discovery`, `core/extension-store`, `services/marketplace/{core,npm}`, and `kb-create` `lock.go`; `DiscoveryManager.checkIntegrity` fails closed (`false`) on read errors and verifies `treeIntegrity`. `dependency-cooldown.mjs` rejects untracked or expired `auditConfig.ignoreCves` entries. |
| S-386.3 | Inspect `.github/workflows/security.yml`, `scripts/local-gate.sh`, `.semgrepignore`, `infra/docker/kb-runtime-base/Dockerfile`, `infra/docker/kb-sandbox-runner/Dockerfile`, `core/sandbox/README.md`, and `docs/security/threat-model.md`; run `node scripts/ci/check-golden-dockerfiles.mjs`. | `audit-go` covers all 12 `go.mod` modules; `security.yml` runs policy/cooldown/golden-docker checks on `pull_request` and pins `govulncheck`/`semgrep` and `gitleaks` SHA-256. Golden Dockerfiles enforce non-root `USER`, no `:latest`, and remove `yarn`/`yarnpkg` in `kb-sandbox-runner`. `core/sandbox/README.md` and `docs/security/threat-model.md` accurately document the 5-persona threat model, trust boundaries, and OCI vs `gVisor`/`Firecracker`/`WASM` rationale. |
