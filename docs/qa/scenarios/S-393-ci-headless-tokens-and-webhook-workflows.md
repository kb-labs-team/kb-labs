---
id: S-393
title: Headless CI automation, scoped API tokens, signed webhooks, and Studio browser journey
persona: team-member
area: workflow
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api, studio, agent]
---

## Goal

CI pipelines, external agents, webhook integrations, and human operators can run KB Labs headlessly without interactive hangs, execute scoped operations with revocable API tokens under strict RBAC, trigger idempotent signed plugin workflows, and verify core Studio routes and plugin widgets in a real browser with zero transport, auth, or layout errors.

## Prerequisites

- [ ] Built `kb-create` binary, workspace CLI, and Playwright browser runner for the real-browser Studio journey.
- [ ] Running local and secured platform profiles with at least one project, Workflow service enabled, and a webhook-declaring test plugin manifest provisioned via `POST /api/v1/webhooks/provision`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-393.1 | Run `kb-create install --json --yes --platform-root <root> ...`, `kb-create start --json --platform-root <root>`, and `kb <cmd> --json` (for example `kb project list --json` and `kb qa cases list --json`) with stdin closed (`/dev/null`) and `TERM=dumb` / non-TTY stdout. | Every command completes deterministically without hanging on interactive prompts (missing required inputs fail immediately with `KB_INSTALL_INPUT_REQUIRED` / `KB_INSTALL_CONFIG_REQUIRED` and non-zero exit code). Stdout contains exactly one valid JSON envelope per invocation with zero ANSI escape sequences, spinner fragments, or interleaved human banners. |
| S-393.2 | In secured mode, mint a scoped personal API token (per [S-103](S-103-api-tokens-for-agents-and-ci.md)) and use it from CI/agent clients to run allowed operations (`kb qa`, `kb review`, `kb release` read/allowed commands, and allowed MCP `tools/call`), then attempt (a) an over-scoped or human-only operation (`/auth/tokens*`, `/auth/sessions*`, `/auth/password/change`, or disallowed plugin tool) and (b) revoke the token and immediately retry the previously allowed call. | Allowed calls succeed cleanly. Over-scoped and human-only calls fail closed with HTTP `403` (`KB_AUTH_FORBIDDEN`) and zero privilege escalation. After revocation, the very next CLI, HTTP, and MCP call using that token is rejected immediately (`401`). Token values never appear in logs, error payloads, or generated artifacts. |
| S-393.3 | Provision a webhook secret via `POST /api/v1/webhooks/provision`, send a validly signed request to `POST /webhooks/:pluginId/:event` that triggers a Workflow run and plugin job, poll/retrieve the run status and produced artifacts, then replay the exact delivery with the same idempotency key, and finally send a request with an invalid or missing signature. | The valid delivery triggers one Workflow run whose plugin job finishes with retrievable status and artifacts. Replaying the same idempotency key is deduplicated cleanly without spawning a duplicate Workflow run. Invalid or missing signatures are rejected with HTTP `401` (or `403` where authorization fails) without dispatching the job or leaking the webhook secret. |
| S-393.4 | Execute a real-browser Playwright journey against both local and secured Studio instances (signed in via browser session in secured mode) covering core routes (overview, projects, workflows, marketplace, activity, settings) and enabled plugin widgets at desktop and narrow viewports; inspect network responses, console errors, DOM overflow, and `host.jsonl`. | Every visited route and widget loads with zero HTTP `401`/`5xx`, zero `ERR_CONNECTION_REFUSED`, zero `Plugin unavailable` fallback cards, `0px` horizontal overflow (`scrollWidth <= clientWidth`), and zero uncaught runtime error records in `host.jsonl`. |

## Dependencies

- [S-103](S-103-api-tokens-for-agents-and-ci.md) defines personal API token creation, scopes, revocation, and human-only credential management boundaries.
- [services/gateway/app/src/webhook/admin-routes.ts](../../../services/gateway/app/src/webhook/admin-routes.ts) and [services/gateway/app/src/webhook/router.ts](../../../services/gateway/app/src/webhook/router.ts) implement webhook provisioning, HMAC/secret verification (`401`), and idempotency deduplication.
- [tools/kb-create/v2/README.md](../../../tools/kb-create/v2/README.md) specifies single-envelope JSON output for headless V2 operations.
- [S-382](S-382-platform-owned-execution-scope-governance.md) and [S-383](S-383-platform-apps-and-host-enrollment.md) cover scoped execution and platform app governance.
