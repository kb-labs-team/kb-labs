# ADR-0066: Staged Platform Adapter Configuration and Async Launcher-Supervised Host Restart

**Date:** 2026-12-25  
**Status:** Accepted  
**Deciders:** KB Labs Team  
**Tags:** platform, adapters, config, launcher, restart, studio, security

## Context

Administrators running local or self-hosted KB Labs installations need to bind
installed adapters and adjust their declared options from Studio without
hand-editing `kb.config.jsonc` or entering plaintext secrets. However, the
current architecture has four gaps:

1. `/api/v1/admin/platform/config` is strictly read-only with a narrow scalar
   allowlist, and Studio exposes no topology-aware capability contract
   distinguishing writable installations from externally managed GitOps
   deployments.
2. `POST /v1/host/restart` in `tools/kb-create/v2/control/server.go` executes
   synchronously: it calls `Stop(kb-host)` before returning HTTP 200, severing
   the connection before the host can acknowledge Studio's request.
3. `platform-layout.json` marks `kb.config.jsonc` with
   `preserveUserState: true`, so ADR-0053 version rollback
   (`layout.RestorePrevious()`) does not restore a broken user configuration.
4. Gateway `/health` caches snapshots and omits a process `bootId` and applied
   config revision, so Studio cannot distinguish a new host process with the
   target configuration from a stale or rolled-back process.

## Decision

1. **Capability-driven, mode-aware honesty.** Separate authentication mode
   (`local` / `secured`) from deployment topology (`launcher` / `manual` /
   `external`). `GET /api/v1/admin/platform/config` exposes per-resource
   capabilities including `adapters.writable` and
   `restartMode: 'launcher' | 'manual' | 'none'`. Low-level sections
   (`generated`, `execution`, `host`, `core`) remain read-only on
   `/admin/platform/configuration`; writable adapter editing lives exclusively
   on `/admin/platform/adapters` (reconciling `S-183` and preserving
   ADR-0047's rejection of a universal raw-config editor).

2. **Desired (staged) vs. Active (`last-known-good`) configuration revisions.**
   Saving adapter changes in Studio writes a staged candidate revision (under
   `<install-root>/state/installer/host/` or equivalent platform state) without
   mutating the active running `kb.config.jsonc` read by newly spawned CLI or
   `kb-project-runtime` processes. Multiple saves before restart preserve the
   confirmed `last-known-good` snapshot intact until a restart succeeds.

3. **Single writer and strict adapter validation.** Adapter binding and options
   are validated atomically as a single operation (`KB_ADAPTER_NOT_INSTALLED`,
   `KB_ADAPTER_SLOT_MISMATCH`, `KB_CONFIG_INVALID`).
   - `secret: true` fields accept **only** full `${ENV_VAR}` references matching
     declared/allowed names; literal plaintext secrets and arbitrary host
     environment probing are rejected. Raw secret values are never returned in
     API responses, logs, activity records, or rollback diagnostics.
   - Switching providers in a slot never automatically carries previous
     provider credentials onto a new provider or endpoint.
   - `authProvider` and `gateway.auth.*` are strictly excluded from the general
     adapter editor (`409 KB_AUTH_OWNER_PROTECTED` for secondary `org-admin`;
     `owner-reauthenticated` required per ADR-0063).

4. **Two-phase async launcher restart protocol.** Preserve the existing
   synchronous `POST /v1/host/restart` (HTTP 200) for CLI callers. Add a
   versioned async restart operation (`prepare` -> host flushes
   `202 Accepted { operationId, priorBootId, targetConfigRevision }` ->
   `commit` -> stop, activate staged config, start, verify, finalize) plus
   durable operation status (`GET /v1/host/restart/:id` / status summary)
   persisted outside `kb-host`:
   ```ts
   type RestartStatus =
     | 'prepared'
     | 'restarting'
     | 'verifying'
     | 'succeeded'
     | 'rolled-back'
     | 'failed';
   ```
   Operations survive client disconnects and deduplicate repeated restart
   clicks into one active operation.

5. **Active-work protection and fail-closed checks.** Re-check
   `active-work-control` authoritatively immediately before stopping the host,
   returning `409 KB_RESTART_WORK_IN_FLIGHT` with active items unless
   `interrupt: true` is supplied. If the active-work check is unavailable, a
   safe restart fails closed without stopping the host.

6. **Verifiable health with `bootId` and `activeConfigRevision`.** Gateway
   `/health` reports a fresh random `bootId` generated per process boot and the
   `activeConfigRevision` loaded at startup (supporting uncached probe reads).
   Studio leaves **Restarting host...** and clears **Pending restart** only when
   `bootId !== priorBootId` AND the durable operation reports `succeeded` for
   the target revision.

7. **Config-only rollback and offline recovery.** On failed startup or `/ready`
   timeout after activating a staged config candidate, `kb-create` automatically
   restores the confirmed `last-known-good` `kb.config.jsonc` snapshot, restarts
   `kb-host` to healthy, and records `rolled-back` with a sanitized failure
   reason so Studio displays what happened after reconnecting. If rollback
   itself fails, the launcher records `failed` with exact `kb-create doctor`
   offline recovery guidance.

8. **Serialization with staged platform updates.** Share the launcher
   lifecycle lock across staged platform updates (ADR-0053), staged config
   activation, and host restarts.

9. **RBAC and multi-tenant installation boundary.** In `secured` mode,
   `/admin/platform/adapters` requires `platform-settings:read` for `GET` and
   `platform-settings:write` plus a verified human `browser-operator` session
   (`SameSite=Strict` cookie + `Origin` + `X-CSRF-Token`) for mutations and
   restarts (`org-admin` and `system:owner`; denying `project-admin`,
   `developer`, `viewer`, `kbl_pat_*`, and `kbl_app_*`). On shared multi-tenant
   hosts, tenant-scoped `org-admin` cannot mutate installation-wide adapters or
   restart the shared host without explicit installation authority.

## Consequences

### Positive

- Local and self-hosted admins can safely switch and configure adapters in
  Studio without editing JSONC or risking plaintext secrets.
- Failed config changes automatically roll back to the confirmed working
  revision instead of trapping the operator outside Studio.
- Async two-phase restart survives `SIGTERM` and keeps the SPA responsive
  during reconnection.
- GitOps/external deployments remain strictly read-only with clear messaging.

### Negative

- Both the TS host/gateway and Go `kb-create` launcher evolve in lockstep
  against shared fixtures in `core/platform/src/launcher-control/fixtures/`.
- Adapter manifests must accurately annotate `secret: true` and `env` metadata
  (including `vibeproxy` and `telegram`).

## References

- [ADR-0045](./0045-executables-roles-and-launcher-control-channel.md)
- [ADR-0047](./0047-config-layers-generated-vs-user.md)
- [ADR-0053](./0053-staged-platform-updates.md)
- [ADR-0061](./0061-platform-trust-boundaries-and-capability-scoping.md)
- [ADR-0063](./0063-pluggable-auth-adapters-and-project-rbac.md)
- [S-183](../qa/scenarios/S-183-studio-platform-settings.md), [S-419](../qa/scenarios/S-419-studio-admin-adapter-configuration.md), [S-426](../qa/scenarios/S-426-managed-async-host-restart.md), [S-427](../qa/scenarios/S-427-staged-config-activation-and-recovery.md)
