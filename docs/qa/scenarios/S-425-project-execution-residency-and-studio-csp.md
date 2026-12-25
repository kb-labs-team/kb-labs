---
id: S-425
title: Project execution residency locks and strict self-origin Studio CSP
persona: security-admin
area: security
priority: P0
status: active
release: false
modes: [local, secured]
surfaces: [cli, studio]
---

## User value

As a security-conscious developer and administrator, I want NDA projects locked to `local-only`, explicit confirmation before `prefer-cloud` ever falls back locally, strict allowlisted metadata sync excluding `.kb/kb.config.local.jsonc`, and a strict `'self'` CSP across both Studio servers without iframes, so sensitive projects stay local and plugin UI trust boundaries remain transparent.

## Prerequisites

- [ ] Studio served through `studio/app/server.js` or `services/gateway/app/src/studio/static.ts`, and a project configured under `Settings → Execution`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-425.1 | Set a project to `local-only` and trigger a cloud registration, metadata sync, or remote log export retry | Registration, telemetry, and execution logs are blocked locally before network egress (via fail-closed revocable `logExportPermitUntil` checked before enqueue and every retry, with Gateway `409` as a second line of defense); `.kb/**` and `.kb/kb.config.local.jsonc` (`S-404`) are never uploaded wholesale. |
| S-425.2 | Set execution preference to `prefer-cloud` while the cloud Control Plane is unreachable and run a task | Execution does not silently fall back to local; the user receives an explicit confirmation prompt (`"Cloud unreachable — run locally?"`). |
| S-425.3 | Load Studio from both `studio/app/server.js` and Gateway static serving | Responses carry a strict `'self'` CSP with self-hosted fonts, nonce or same-origin bootstrap config, `HttpOnly; Secure; SameSite=Strict` cookies, and no `<iframe sandbox>` plugin wrappers; plugin updates display a Permission Diff Gate and transparent Trust Matrix. |
| S-425.4 | Deploy Studio in cloud container mode (`kb-studio` alongside `kb-gateway` behind a single-origin reverse proxy) while keeping local `rspack` dev and single-host Gateway static serving unchanged | `kb-studio` runs non-root and read-only with same-origin `KB_API_BASE_URL=/api/v1` (never leaking internal Docker hostnames such as `http://kb-gateway:4000` into browser config or `connect-src`), exposes `/health` and `/ready` probes with graceful `SIGTERM`/`SIGINT` shutdown, and the cloud reverse proxy routes `/api/*`, `/auth/*`, `/hosts/*`, and `/plugins/*` directly to `kb-gateway` and `/*` to `kb-studio` on the same origin so UI rollouts never restart `kb-gateway` or drop `kb-node` WSS sessions. |
