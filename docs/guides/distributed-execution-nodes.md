# Distributed Execution Nodes & Isolated Previews

> **Post-Release-1 guide (`release: false`).** This guide documents the distributed execution plane introduced in [ADR-0064](../adr/0064-distributed-execution-plane-and-project-nodes.md) and scenarios [`S-420`](../qa/scenarios/S-420-execution-plane-workspace-contract-and-containment.md)–[`S-425`](../qa/scenarios/S-425-project-execution-residency-and-studio-csp.md). Release 1 `local` mode is unchanged and carries zero embedded node, queue, or pull-lease overhead.

This guide shows platform administrators and developers how to enroll outbound-connected `kb-node` workers, assign compute to projects via hardware passports, drain nodes without losing confirmed work, enforce project execution residency locks, expose temporary previews through `@kb-labs/preview`, and review the plugin security and trust matrix.

## 1. Scope & Prerequisites

### When this applies

Use this guide when running a **secured Control Plane** (`Gateway`, `State/DB/KV`, S3-compatible object storage, and the durable pull-lease queue) with remote Linux worker nodes (`kb-node`) executing agent sessions, workflows, cron jobs, and commits on behalf of Studio Web/PWA and CLI users.

### Local mode invariant

In `local` mode, solo developers continue running plugins directly on their workstation with no `kb-node`, no pull-lease queue, and no S3 snapshot requirement.

### Implementation status note

The core host routes (`POST /hosts/enrollments`, `POST /hosts/register`, `GET /hosts`, `GET /hosts/:hostId`, `DELETE /hosts/:hostId`) are registered in `services/gateway/app/src/server.ts`. The Wave 2 control-plane contracts (`GET /hosts/onboarding`, `PATCH /hosts/:hostId/projects`, `POST /hosts/:hostId/drain`, `POST /hosts/:hostId/leases/claim`, and `POST /hosts/:hostId/leases/:leaseId/complete`) are implemented in `ExecutionLeaseQueue`, `HostRegistry`, and verified by the [`s421-s425-distributed-execution.integration.test.ts`](../../services/gateway/app/src/__tests__/s421-s425-distributed-execution.integration.test.ts) integration contract suite.

### Prerequisites

- A secured KB Labs Control Plane reachable over HTTPS/WSS from worker nodes (workers initiate **outbound** connections only — no inbound public firewall ports are required).
- An administrator bearer token with `PLATFORM_SETTINGS_WRITE` permission (`api-token`, `platform-app`, and `host-runner` credential sources cannot issue enrollment tokens or manage node assignments).
- One or more Linux hosts running a supported container/isolation runtime engine: `docker`, `sysbox`, `firecracker`, `kata`, or `process`.
- For previews: `@kb-labs/preview` installed in the project and a separate registrable preview domain (`*.kbpreview.<domain>`) configured on Gateway.

## 2. Quick Node Enrollment

Node enrollment uses short-lived single-use `kbl_enroll_*` tokens stored in the operator's shell environment so raw secrets never enter LLM chat logs or command history snippets.

### Step 1 — Issue a single-use enrollment token

Call `POST /hosts/enrollments` with your administrator token:

```bash
curl -sS -X POST "https://gateway.example.com/hosts/enrollments" \
  -H "Authorization: Bearer $KB_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "namespaceId": "ns-prod",
    "ttlMs": 3600000
  }'
```

- `namespaceId` (optional string, minimum length 1): must match the caller's namespace when auth is enabled.
- `ttlMs` (optional integer): positive lifetime in milliseconds, up to `86400000` (24 hours).

The endpoint returns `201 Created` with `{ "ok": true, "data": { "token": "kbl_enroll_...", ... } }`.

### Step 2 — Export the token locally

Set the returned token in your shell before running enrollment commands or starting an SSH setup agent:

```bash
export KB_ENROLL_TOKEN="<paste-single-use-token>"
```

Replace `<paste-single-use-token>` with the `token` returned in Step 1.

### Step 3 — Register the node with its hardware passport

Send `POST /hosts/register` using `Authorization: Bearer $KB_ENROLL_TOKEN`. The body conforms to `HostRegistrationSchema` in [`services/gateway/contracts/src/host.ts`](../../services/gateway/contracts/src/host.ts):

```bash
curl -sS -X POST "https://gateway.example.com/hosts/register" \
  -H "Authorization: Bearer $KB_ENROLL_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "gpu-node-1",
    "namespaceId": "ns-prod",
    "hostType": "cloud",
    "capabilities": ["execution", "filesystem"],
    "workspacePaths": ["/srv/workspaces"],
    "hardware": {
      "cpuCores": 16,
      "memoryMb": 65536,
      "diskGb": 512,
      "gpu": {
        "vendor": "nvidia",
        "model": "L40S",
        "vramMb": 49152,
        "count": 1
      },
      "runtimes": ["docker"],
      "arch": "x64",
      "os": "linux"
    }
  }'
```

Replace `gpu-node-1`, `ns-prod`, and the `hardware` values with your host's actual resources. A successful registration returns `201 Created`:

```json
{
  "hostId": "host_...",
  "machineToken": "...",
  "status": "offline"
}
```

Store `machineToken` securely on the node; the node presents it when opening its outbound WSS connection to `/hosts/connect`, after which its status transitions to `online`.

Allowed `capabilities` values: `filesystem`, `git`, `editor-context`, `execution`. Allowed `hostType` values: `local`, `cloud`.

### Copyable safe SSH Agent setup prompt

This prompt matches the secret-free bundle generated by `buildAdminNodeOnboardingBundle` in [`services/gateway/core/src/lease-queue.ts`](../../services/gateway/core/src/lease-queue.ts). It references `$KB_ENROLL_TOKEN` from the shell and never embeds raw `kbl_enroll_*` tokens in chat:

```text
Enroll this Linux host as a KB Labs execution node for namespace "ns-prod".
Read the setup guide at https://gateway.example.com/docs/nodes/enroll if needed.
Do NOT ask me to paste the enrollment token into chat or pass it as a CLI flag. Read KB_ENROLL_TOKEN strictly from the shell environment ($KB_ENROLL_TOKEN).
Run: kb-host-agent enroll --gateway "https://gateway.example.com" --namespace "ns-prod"
Verify the node connects outbound over WSS and reports status "online" with its hardware passport.
```

Replace `ns-prod` and `https://gateway.example.com` with your namespace ID and public Gateway URL before copying the prompt.

## 3. Hardware Passports & Project-Assigned Nodes

### Inspect registered nodes

List all hosts in your namespace via `GET /hosts` (or inspect one host with `GET /hosts/:hostId`):

```bash
curl -sS "https://gateway.example.com/hosts" \
  -H "Authorization: Bearer $KB_ADMIN_TOKEN"
```

Response (`HostListResponseSchema`):

```json
{
  "hosts": [
    {
      "hostId": "host_...",
      "name": "gpu-node-1",
      "namespaceId": "ns-prod",
      "capabilities": ["execution", "filesystem"],
      "status": "online",
      "lastSeen": 1766629460000,
      "connections": ["conn_..."],
      "hostType": "cloud",
      "projectIds": ["prj_ml"],
      "hardware": {
        "cpuCores": 16,
        "memoryMb": 65536,
        "diskGb": 512,
        "gpu": {
          "vendor": "nvidia",
          "model": "L40S",
          "vramMb": 49152,
          "count": 1
        },
        "runtimes": ["docker"],
        "arch": "x64",
        "os": "linux"
      }
    }
  ]
}
```

When authenticated as a `host-runner`, `GET /hosts` returns only that runner's own host descriptor. Possible `status` values: `online`, `offline`, `degraded`, `reconnecting`, `draining`.

### Hardware passport schema

Defined by `NodeHardwarePassportSchema` in [`services/gateway/contracts/src/protocol.ts`](../../services/gateway/contracts/src/protocol.ts):

| Field | Type | Description |
|---|---|---|
| `cpuCores` | positive number | Available logical CPU cores. |
| `memoryMb` | positive number | Total RAM in MiB. |
| `diskGb` | positive number | Available disk capacity in GiB. |
| `gpu` | object (optional) | `{ vendor, model, vramMb?, count }` where `count` is a positive integer. |
| `runtimes` | array (default `["docker"]`) | Supported engines: `docker`, `sysbox`, `firecracker`, `kata`, `process`. |
| `arch` | string (optional) | Host CPU architecture (for example `x64`, `arm64`). |
| `os` | string (optional) | Host operating system (for example `linux`). |

### Match node profiles to projects

Assign nodes to project IDs using `PATCH /hosts/:hostId/projects` (operator-only; `host-runner` tokens receive `403`):

```bash
curl -sS -X PATCH "https://gateway.example.com/hosts/host_abc123/projects" \
  -H "Authorization: Bearer $KB_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "projectIds": ["prj_ml"]
  }'
```

Typical pool assignments:

| Node profile | Example hardware passport | Best-fit projects |
|---|---|---|
| GPU node | `gpu` present (`vendor`, `model`, `vramMb`, `count`), high RAM/disk | ML training, inference, notebook workloads |
| High-RAM Sysbox node | Large `memoryMb` + `runtimes: ["sysbox"]` | Multi-service nested `docker compose` stacks (for example PHP + DB + queue) |
| Lightweight node | Modest `cpuCores` / `memoryMb`, `runtimes: ["docker"]` | React/frontend apps, docs sites, lightweight APIs |

End-users in Studio only see **Projects, Agent Sessions, Workflows, Preview, and Commit**. Studio Shell does not expose internal node assignment controls, sleep/wake toggles, or CPU/GPU pickers.

### Routing modes within a project's node pool

| Workload | `workspaceMode` / handler declaration | Placement behavior |
|---|---|---|
| Interactive agent session & mutable workspace (`ctx.cwd`) | `workspaceMode: "sticky"`, `stickyInteractive: true` | Keeps sticky single-node affinity while the pinned node is healthy; fails over from the last confirmed S3 revision on `drain` or loss. |
| Clean-ref workflow or cron run | `workspaceMode: "clean-ref"`, `stickyInteractive: false` | Fans out in parallel across all assigned healthy nodes for the project. |
| Metadata, history, approvals, and preview management | `workspace: "none"` on manifest handler | Runs inside an isolated Control-Plane worker pool even when `0` project nodes are online. |

When a manifest handler omits `workspace`, `getHandlerWorkspaceMode(manifest, host, id)` derives `'write'` if the handler has `fs.write` or non-empty `shell.allow`, `'read'` if it has `fs.read`, and `'none'` otherwise.

Two additional remote invariants prevent cross-project collisions and implicit stack assumptions:

- **Project-keyed streaming scope:** `sessionScope(ctx)` in `@kb-labs/agents` keys EventBus topics by `[tenantId, 'project:<projectId>']` whenever a non-`_platform` `projectId` is present (falling back to `cwd:<resolvedCwd>` only in legacy local calls), preventing collisions when multiple projects mount at `/workspace`.
- **Zero stack-guessing:** Remote runtimes may pass `installDeps: false` in `MaterializeWorkspaceRequest`, disabling automatic `pnpm install --frozen-lockfile --ignore-scripts` in `WorktreeWorkspaceAdapter`.

## 4. Zero-Downtime Node Draining & Failover

Before patching, resizing, or decommissioning an active node, drain it so in-flight interactive workspaces move cleanly to another assigned node for the project.

### Trigger a drain

```bash
curl -sS -X POST "https://gateway.example.com/hosts/host_abc123/drain" \
  -H "Authorization: Bearer $KB_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "s3SnapshotKey": "s3://kb-snapshots/prj_ml/rev-2.tar.zst",
    "workspaceRevision": "rev-2"
  }'
```

Expected response (`200 OK`):

```json
{
  "ok": true,
  "data": {
    "draining": true,
    "requeuedTaskIds": ["task-failover-1"],
    "releasedProjectIds": ["prj_ml"]
  }
}
```

### What happens internally (`ExecutionLeaseQueue.drainHost`)

1. **Stop new work:** The host is marked `draining` (with `drainingAt` timestamp) in both `HostRegistry` and the dispatcher (`globalDispatcher.setDraining(hostId, namespaceId, true)`), and subsequent `POST /hosts/:hostId/leases/claim` calls return `{ "lease": null }`.
2. **Persist confirmed S3 revision & release affinity:** `s3SnapshotKey` and `workspaceRevision` are recorded in project state, and the draining host's sticky pin is cleared for affected projects.
3. **Bump monotonic `epoch`:** Every leased `stickyInteractive` task on the drained host is requeued with `epoch = Math.max(task.epoch, projectState.maxEpoch) + 1`.
4. **Fence stale commits:** If the draining host later attempts `POST /hosts/:hostId/leases/:leaseId/complete` using the old `epoch`, `ExecutionLeaseQueue.commitLeaseResult` throws `StaleLeaseEpochError` and Gateway rejects it with `409 Conflict` (`KB_CONFIG_CONFLICT`).
5. **Fail over to a healthy peer:** Another healthy node assigned to the same project claims the requeued task via `POST /hosts/:hostId/leases/claim`, receives the higher `epoch`, `s3SnapshotKey`, and `workspaceRevision`, restores the confirmed workspace revision from S3, and completes the lease using the new `epoch`.

> **Durability guarantee:** Durability covers **confirmed metadata revisions** recorded in the Control-Plane DB unless S3 object verification is explicitly enabled to verify the underlying snapshot object exists before acknowledgment.

## 5. Project Execution Residency

Execution residency policies are enforced locally before any cloud network egress by [`core/project-registry/src/residency-policy.ts`](../../core/project-registry/src/residency-policy.ts).

| Mode | Behavior | When to use |
|---|---|---|
| `local-only` | Hard lock. `assertCloudSyncAllowed` throws `ErrorEnvelopeError` with code `KB_CONFIG_CONFLICT` before any network call, blocking cloud registration, metadata sync, and telemetry. | Sensitive NDA repositories that must never touch remote infrastructure. |
| `prefer-local` | Default in `resolveExecutionTargetDecision`. Runs tasks locally (`{ action: "run-local" }`). | Solo local development with optional cloud backup. |
| `prefer-cloud` | Runs in the cloud when reachable (`{ action: "run-cloud" }`). If the cloud Control Plane is unreachable and the user has not confirmed fallback, **never** silently falls back to local — returns `{ action: "confirm-local-fallback", prompt: "Cloud unreachable — run locally?" }`. | Remote/mobile-first projects where silent local execution could surprise the user or violate environment assumptions. |

### Allowlisted cloud metadata sync (excludes `.kb/kb.config.local.jsonc`)

`isAllowedCloudMetadataSyncPath(relativePath)` enforces a strict POSIX-relative allowlist. Only these paths may ever be synced as cloud metadata:

- `project.json`
- `package.json`
- `manifests/<plugin>/manifest.json` and `manifests/@<scope>/<plugin>/manifest.json`
- `plugins/<plugin>/dist/manifest.json` and `plugins/@<scope>/<plugin>/dist/manifest.json`

Everything else fails closed, including:

- `.kb/**` — specifically excluding `.kb/kb.config.local.jsonc` ([`S-404`](../qa/scenarios/S-404-local-config-layer-and-provenance-tracing.md))
- `.git/**`
- Secret basenames (`.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`)
- Absolute paths, Windows drive prefixes (`C:\...`), backslashes, null bytes, leading/trailing/double slashes, and `.` / `..` traversal segments

## 6. Explicit Live Previews via `@kb-labs/preview`

The platform never auto-exposes arbitrary open ports. Developers, workflows, and Agents (via MCP) explicitly create and revoke temporary previews using `@kb-labs/preview` ([`S-424`](../qa/scenarios/S-424-preview-plugin-and-isolated-domain-tunnel.md)).

### CLI commands and flags

Verified directly against [`plugins/preview/src/commands/flags.ts`](../../plugins/preview/src/commands/flags.ts) and [`plugins/preview/src/manifest.ts`](../../plugins/preview/src/manifest.ts):

```bash
# Start a preview URL for a loopback port (defaults: --ttl=60 --host=127.0.0.1 --path=/)
kb preview start --port=3000
kb preview start --port=5173 --ttl=120 --name=web --domain=kbpreview.example.com --json

# List preview URLs for the active project
kb preview list
kb preview list --json

# Stop an active preview URL by ID
kb preview stop --id=prev_abc123
kb preview stop --id=prev_abc123 --json
```

| Command | Flag | Type | Default | Constraints / Notes |
|---|---|---|---|---|
| `kb preview start` | `--port` | number | required | Integer `1..65535` |
| `kb preview start` | `--ttl` | number | `60` | Lifetime in minutes (`5..1440`) |
| `kb preview start` | `--name` | string | `preview-<port>` | Optional label, max 64 characters |
| `kb preview start` | `--host` | string | `127.0.0.1` | Loopback only (`127.0.0.1`, `localhost`, `::1`); non-loopback fails with `KB_HOST_EXPOSURE_REFUSED` |
| `kb preview start` | `--path` | string | `/` | Base path forwarded on target; must start with `/` and contain no whitespace |
| `kb preview start` | `--domain` | string | `preview.kb.local` | Isolated preview domain suffix (must not collide with Studio domain) |
| `kb preview start` | `--json` | boolean | `false` | Emit machine-readable JSON |
| `kb preview list` | `--json` | boolean | `false` | Emit machine-readable JSON |
| `kb preview stop` | `--id` | string | required | Preview tunnel ID (for example `prev_abc123`) |
| `kb preview stop` | `--json` | boolean | `false` | Emit machine-readable JSON |

### Plugin REST routes, workflows, and Studio page

All `@kb-labs/preview` handlers declare `workspace: 'none'`, so listing and stopping previews work even when no project node is active.

- **Plugin REST API** (`basePath`: `/v1/plugins/preview`):
  - `POST /v1/plugins/preview/tunnels` — start a preview tunnel (JSON body matching `StartPreviewInput`: `port`, optional `ttlMinutes`, `name`, `host`, `path`, `previewDomain`, `studioDomain`).
  - `GET /v1/plugins/preview/tunnels` — list tunnels for the active project.
  - `DELETE /v1/plugins/preview/tunnels/:tunnelId` — stop an active tunnel.
- **Workflow handlers:** `preview-start`, `preview-stop`.
- **Studio page:** `Apps → Preview` (`/p/preview`).

Example REST call:

```bash
curl -sS -X POST "https://gateway.example.com/v1/plugins/preview/tunnels" \
  -H "Authorization: Bearer $KB_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "port": 5173,
    "ttlMinutes": 120,
    "name": "web",
    "host": "127.0.0.1",
    "path": "/",
    "previewDomain": "kbpreview.example.com"
  }'
```

### Gateway isolated registrable domain & security invariants

At the Gateway edge ([`services/gateway/app/src/preview/routes.ts`](../../services/gateway/app/src/preview/routes.ts)), preview tunnels are managed under `/api/v1/previews` (`POST`, `GET`, `DELETE /api/v1/previews/:tunnelId`) and proxied over an isolated registrable domain (`*.kbpreview.<domain>`):

- **Domain collision refusal:** Gateway refuses to start if `previewDomain` equals, overlaps, or shares the registrable domain of Studio (`KB_HOST_EXPOSURE_REFUSED`).
- **Cookie isolation & stripping:** Studio uses host-only `SameSite=Strict` cookies (`kb_access`, `kb_refresh`, `kb_csrf`; `kb_access` and `kb_refresh` are `HttpOnly`, and all three carry `Secure` in production). On the isolated preview domain, `stripStudioCookies` removes `kb_access`, `kb_refresh`, `kb_csrf`, and any `__Host-*` cookies from incoming `Cookie` headers before forwarding upstream, and `stripStudioSetCookies` strips them from upstream `Set-Cookie` responses. Preview responses also set `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- **One-time token hashing:** Preview tokens (`kbp_*`) are returned once at tunnel creation and persisted solely as SHA-256 hashes. Callers authenticate via `x-kb-preview-token`, `kb_preview_token` query parameter, `Authorization: Bearer kbp_...`, or a project-scoped JWT authorized for `PROJECTS_READ` and `@kb-labs/preview` access.
- **Error status codes:**

| Status | Error code | Cause |
|---|---|---|
| `401` | `KB_AUTH_REQUIRED` | Missing or invalid preview token / bearer credential. |
| `403` | `KB_AUTH_FORBIDDEN` | Caller namespace/project mismatch or missing required permission. |
| `404` | `KB_RUNTIME_RESOURCE_NOT_FOUND` | Unknown preview subdomain or tunnel ID. |
| `409` | `KB_CONFIG_CONFLICT` | Requested preview subdomain is already active. |
| `410` | `KB_ACTIVITY_EXPIRED` | Tunnel TTL has expired. |

## 7. Transparent Security & Trust Matrix

KB Labs deliberately enforces strict OS containment for backend plugin execution while being transparent that Studio UI plugins share the browser origin without `<iframe sandbox>`.

| Surface | Isolation boundary | What is enforced | What is NOT isolated |
|---|---|---|---|
| **Project command runtime** (`kb-node`) | Sysbox rootless container (self-hosted nested `docker compose`) or Firecracker/Kata MicroVM (multi-tenant SaaS) | Persistent writable rootfs layer, isolated `dockerd` volume, sleep-prevention lease for managed background tasks until exit or TTL. | Agent-installed tools persist inside that project's runtime layer; `git.push` and Draft PR credentials are **never** stored on `kb-node` disk (Control-Plane vault only). |
| **Backend plugin handlers** | Immutable per-plugin OS cells (`--read-only --cap-drop=ALL`) verified by SHA-256 SRI + Ed25519 signature via `marketplace.lock` | Separate cell from the mutable agent rootfs. Fail-closed mount projection and read-only overlays for `protectedPaths`. Container network grants fail closed with `KB_RUNTIME_CONTAINER_NETWORK_UNSUPPORTED`. | Does not protect the browser UI origin if the user installs an untrusted Studio UI plugin widget. |
| **Studio UI plugin widgets** | Same-origin browser execution (**no** `<iframe sandbox>`) | Strict `'self'` CSP on both [`studio/app/server.js`](../../studio/app/server.js) and [`services/gateway/app/src/studio/static.ts`](../../services/gateway/app/src/studio/static.ts), `HttpOnly; Secure; SameSite=Strict` cookies, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, plus `PluginTrustMatrixNotice` and `PermissionDiffGate` in Studio. | UI plugin scripts execute inside the Studio origin. Only install trusted UI plugins. |

### Fail-closed container mount projection & `protectedPaths`

In [`core/plugin-execution-factory/src/container-spec.ts`](../../core/plugin-execution-factory/src/container-spec.ts), `createContainerExecutionSpec` validates every `permissions.fs.read` / `permissions.fs.write` entry before launching a container:

- **Rejected unrepresentable leading wildcards:** patterns such as `**/*.php`, `**/.git/**`, `*.json`, and `/workspace/*.php` throw `Disallowed unrepresentable root wildcard container mount` instead of silently collapsing to `.`.
- **Rejected traversal & out-of-workspace mounts:** patterns containing `..` (for example `src/../**/*.php`) throw `Disallowed container mount traversal`; absolute paths outside `/workspace` throw `Disallowed container mount outside /workspace`.
- **Permitted patterns:** explicit workspace roots (`.`, `**/*`, `/workspace`, `/workspace/**`) and static directory prefixes (for example `src/**/*.ts` → `src`).
- **Protected subpaths:** whenever `.` or `/workspace` is mounted `read-write`, `computeProtectedPaths` records:
  - `.git` (unless explicitly granted as a writable subpath or subtree)
  - `.git/config` and `.git/hooks` (always protected)
  - `.kb` (unless explicitly granted as writable)
- **Mount enforcement:** [`adapters/environment-docker/src/index.ts`](../../adapters/environment-docker/src/index.ts) overlays every existing `protectedPaths` entry as `readonly` **after** binding `/workspace` and rejects symlink escapes before invoking Docker.

### Strict `'self'` Studio CSP

Both `studio/app/server.js` and `services/gateway/app/src/studio/static.ts` generate the same self-origin Content Security Policy via `buildStudioCspHeader`:

```text
default-src 'self'; script-src 'self' 'sha256-<bootstrap-script-hash>'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self' <configured-api-and-ws-origins>; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'
```

- Fonts are self-hosted (`font-src 'self' data:`).
- Inline runtime bootstrap configuration is permitted only by exact SHA-256 hash (`'sha256-<hash>'`), with no `'unsafe-eval'`.
- `frame-ancestors 'none'` and `X-Frame-Options: DENY` block framing of Studio itself.

### Permission Diff Gate on plugin updates

In [`studio/app/src/modules/plugins/components/permission-diff-gate.tsx`](../../studio/app/src/modules/plugins/components/permission-diff-gate.tsx):

- **`PluginTrustMatrixNotice`** is displayed in the plugin install dialog, explicitly stating that backend execution is isolated in OS cells governed by `manifest.json` while Studio UI widgets share the same browser origin without `<iframe sandbox>`.
- **`PermissionDiffGate`** computes added, removed, and unchanged permissions via `computePermissionDiff(previousPermissions, nextPermissions)`. Whenever an update requests new permissions (`+ <permission>`), the user must explicitly check the confirmation box before proceeding.

## Related Documentation

- [ADR-0064: Distributed Execution Plane, Project-Assigned Nodes, and Physical Capsule Isolation](../adr/0064-distributed-execution-plane-and-project-nodes.md)
- [ADR-0043: Host and Project Runtime Topology](../adr/0043-host-and-project-runtime-topology.md)
- [ADR-0044: Project Registry and Project ID](../adr/0044-project-registry-and-project-id.md)
- [ADR-0049: Unified Error Envelope and Catalog](../adr/0049-unified-error-envelope-and-catalog.md)
- [ADR-0061: Platform Trust Boundaries and Capability Scoping](../adr/0061-platform-trust-boundaries-and-capability-scoping.md)
- [ADR-0063: Pluggable Auth Adapters and Project RBAC](../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- Scenarios: [`S-404`](../qa/scenarios/S-404-local-config-layer-and-provenance-tracing.md), [`S-420`](../qa/scenarios/S-420-execution-plane-workspace-contract-and-containment.md), [`S-421`](../qa/scenarios/S-421-project-assigned-nodes-and-admin-onboarding.md), [`S-422`](../qa/scenarios/S-422-mobile-workflow-cron-and-offline-control-plane.md), [`S-423`](../qa/scenarios/S-423-agent-sessions-managed-processes-and-independent-commit.md), [`S-424`](../qa/scenarios/S-424-preview-plugin-and-isolated-domain-tunnel.md), [`S-425`](../qa/scenarios/S-425-project-execution-residency-and-studio-csp.md)
