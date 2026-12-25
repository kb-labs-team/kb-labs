---
id: S-419
title: Admin — configure platform adapters safely with topology-aware capabilities and RBAC
persona: team-admin
area: studio
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api, cli]
---

## User value

As a platform administrator operating a writable local or self-hosted
installation, I can bind installed adapters and edit their declared flat options
from Studio without hand-editing `kb.config.jsonc` or exposing plaintext
secrets, while externally managed deployments stay honestly read-only and
`authProvider` ownership remains protected.

## Prerequisites

- [ ] A running KB Labs host with Studio served by the Gateway.
- [ ] Installed adapters covering at least two providers for one slot (for example `@kb-labs/adapters-openai` and `@kb-labs/adapters-vibeproxy` for `llm`) and one adapter for a different slot (for example `@kb-labs/adapters-telegram` for `notifier`).
- [ ] Both writable (`adapters.writable: true`) and externally managed read-only (`adapters.writable: false`, `restartMode: "none"`) deployment configurations available.
- [ ] In `secured` mode: `system:owner` (with and without `owner-reauthenticated`), secondary `org-admin`, `project-admin`, `developer`, delegated `kbl_pat_*`, and Platform App `kbl_app_*` credentials.

## Steps

| # | Action | Expected |
|---|---|---|
| S-419.1 | Open Studio **Administration → Platform → Adapters** (`/admin/platform/adapters`) and **Configuration** (`/admin/platform/configuration`) on both writable and externally managed installations, and send a direct adapter write request when `adapters.writable` is `false`. | `GET /api/v1/admin/platform/config` returns resource capabilities (`adapters.writable`, `restartMode`). `/admin/platform/configuration` remains read-only (`generated`, `execution`, `host`, `core`) in all modes. On externally managed installations, `/admin/platform/adapters` renders read-only with an external-management notice and direct write requests fail with a typed error. |
| S-419.2 | On a writable installation, switch the `llm` slot binding to an installed `llm` adapter, update declared scalar options (`model`, `baseURL`, `temperature`), save, and inspect staged state; also try binding an uninstalled package, binding `@kb-labs/adapters-telegram` into `llm`, submitting an invalid option type, and switching from OpenAI to VibeProxy without specifying new credentials. | Valid binding + options validate atomically and write a staged candidate revision (showing **Pending restart**). Uninstalled packages fail with `KB_ADAPTER_NOT_INSTALLED`, wrong-slot bindings fail with `KB_ADAPTER_SLOT_MISMATCH`, and invalid option types fail with `KB_CONFIG_INVALID`. Switching providers never silently carries old provider credentials onto the new provider or endpoint. |
| S-419.3 | Inspect `secret: true` fields on `@kb-labs/adapters-openai`, `@kb-labs/adapters-vibeproxy`, and `@kb-labs/adapters-telegram`; observe `Set` / `Not set` status badges; attempt to save a plaintext secret (`sk-test-1234567890`) or an unallowlisted arbitrary host env reference (`${HOME}`). | All credential fields (`apiKey`, `botToken`) declare `secret: true` and accept only full allowlisted `${ENV_VAR}` references, displaying read-only `Set` or `Not set` badges with doctor hints when unset. Plaintext secrets and arbitrary env probes are rejected before saving; API responses, audit entries, and logs never expose raw secret values. |
| S-419.4 | In `secured` mode, test `GET /api/v1/admin/platform/config` and adapter mutation requests as: (a) `project-admin` and `developer`, (b) `kbl_pat_*` (`source: "api-token"`), (c) `kbl_app_*`, (d) `org-admin` missing `X-CSRF-Token` or with foreign `Origin`, (e) verified `org-admin` / `system:owner` `browser-operator` on a single-tenant installation, and (f) tenant-scoped `org-admin` on a shared multi-tenant host. | `project-admin` and `developer` receive `403 KB_AUTH_FORBIDDEN` (`platform-settings:read`) even on `GET`. Delegated `kbl_pat_*`, `kbl_app_*`, and CSRF/`Origin`-invalid requests receive `403 KB_AUTH_FORBIDDEN`. Valid `browser-operator` writes succeed on single-tenant installations with redacted audit/activity events, while tenant-scoped `org-admin` on a shared multi-tenant host cannot mutate installation-wide adapters. |
| S-419.5 | In `secured` mode, attempt to bind or modify an `authProvider` or `gateway.auth.*` option through the adapters UI or API as secondary `org-admin` and as `system:owner` without fresh step-up re-authentication. | Secondary `org-admin` is denied with `409 KB_AUTH_OWNER_PROTECTED` (audited). `system:owner` requires `owner-reauthenticated` step-up assurance; `authProvider` cannot be altered through the general adapter editor and config remains unchanged. |

## Dependencies

- [ADR-0066](../../adr/0066-staged-adapter-config-and-async-host-restart.md) defines staged adapter configuration, secret reference hygiene, and RBAC rules.
- [S-183](S-183-studio-platform-settings.md) aligns core vs adapter platform settings behavior.
- [S-293](S-293-vibeproxy-adapter-selection.md), [S-338](S-338-marketplace-registry-adapter-catalog-install.md), [S-400](S-400-owner-protection-delegated-iam-and-break-glass-recovery.md), and [S-401](S-401-organization-and-project-scoped-rbac.md) cover adapter selection and Owner/RBAC invariants.
