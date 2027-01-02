---
id: S-386
title: Supply-chain pnpm cooldown sync, static adapter manifest discovery, full integrity, and Golden Docker images
persona: platform-operator
area: platform
priority: P0
status: active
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
| S-386.4 | Inspect `.github/workflows/preview.yml`, `.github/workflows/kb-deploy-apply.yml`, `.github/workflows/preview-teardown.yml`, `.github/workflows/security.yml`, `.github/workflows/ci.yml`, and `infra/preview/deploy.yaml.tmpl`; run `actionlint` and `node --test scripts/ci/workflow-supply-chain-hardening.test.mjs`. | `preview.yml` pins `yq` (`v4.45.1`, SHA-256 `654d2943ca1d3be2024089eb4f270f4070f491a0610481d128509b2834870049`), declares explicit least-privilege `permissions:` across all jobs, and isolates untrusted PR `docker build` / bundling (`Preview / Build preview images`, without `environment: preview` or `PREVIEW_SSH_KEY`) from SSH deployment (`Preview / Deploy preview`, checking out only `github.event.pull_request.base.sha` and never executing files from the PR `HEAD`). `kb-deploy-apply.yml` declares explicit minimal `permissions:` (`contents: read` at workflow/`plan` level, `contents: write` on `apply`), defaults `kb-deploy-version` to pinned `v2.124.0-binaries` instead of `latest`, and verifies `kb-deploy-linux-amd64` SHA-256 against the pinned hash or release `checksums.txt` (or optional `kb-deploy-sha256` input) before `install -m 0755`. `preview-teardown.yml` declares `permissions: { contents: read, pull-requests: write }` and `umask 077` before writing `~/.ssh/preview.key`; `security.yml` declares `permissions: { contents: read }` on `audit-npm`; `ci.yml` pins `azure/setup-helm` to `b9e51907a09c216f16ebe8536097933489208112 # v4.3.0`; and `infra/preview/deploy.yaml.tmpl` uses canonical `services/gateway/**` watch path and `services/gateway/app/Dockerfile`. |
