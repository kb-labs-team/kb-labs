# ADR-0064: Distributed Execution Plane, Project-Assigned Nodes, and Physical Capsule Isolation

- **Status:** Proposed
- **Date:** 2026-12-25
- **Owners:** Platform Architecture & Studio UX
- **Related:** [ADR-0020](0020-identity-and-authentication.md), [ADR-0043](0043-host-and-project-runtime-topology.md), [ADR-0044](0044-project-registry-and-project-id.md), [ADR-0049](0049-unified-error-envelope-and-catalog.md), [ADR-0050](0050-product-cases-are-the-specification.md), [ADR-0057](0057-studio-navigation-panels.md), [ADR-0058](0058-agent-execution-policy.md), [ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0063](0063-pluggable-auth-adapters-and-project-rbac.md)
- **Cases:** `S-420`–`S-425` (all `status: active`, `release: false` — outside Release 1; contracts, unit/integration suites, and Studio controls are implemented as foundation slices, while full live E2E suites and production deployment infrastructure remain post-Release-1 work)

## Context

KB Labs runs cleanly in `local` mode on a solo developer's machine, where plugins execute via `in-process` / `worker-pool` (or optional local container mode) directly against a local repository directory. Moving to remote/cloud and mobile-driven workflows (launching agent sessions, workflows, cron jobs, releases, and previews from Studio PWA on a phone while compute runs on N purchased VMs, GPU servers, or Kubernetes pods) exposes four structural gaps if naively layered on top of local assumptions:

1. **Workspace-access ambiguity:** `getHandlerPermissions` merges plugin-level `permissions.fs` into every handler, so metadata/DB REST routes inherit `fs` and would unnecessarily wake remote compute nodes.
2. **Container mount over-grant:** `createContainerExecutionSpec` truncated leading-wildcard glob patterns (`**/*.php`, `**/.git/**`) to `.` (silently mounting all of `/workspace` read-write) without protecting `.git/hooks`, `.git/config`, or `.kb`.
3. **Remote `cwd` collision & stack-guessing:** In remote nodes every project mounts at `/workspace`, causing `sessionScope(ctx)` in `@kb-labs/agents` (`[tenantId, resolve(ctx.cwd)]`) to collide across projects of the same tenant. Meanwhile `WorktreeWorkspaceAdapter` defaults to `installDeps: true` (`pnpm install --frozen-lockfile --ignore-scripts`), guessing Node/pnpm stacks.
4. **Trust, UX, and authority boundaries:** Mixing mutable agent rootfs with plugin execution lets a compromised runtime mutate plugin binaries; exposing "Space" / `Sleep/Wake` / `CPU/GPU` controls clutters Studio UX for end-users; `<iframe sandbox>` degrades plugin UI ergonomics without removing the need for an honest trust model.

## Decision

### 1. Scope & Local Invariant

- Release 1 `local` mode remains untouched: zero embedded node, queue, or pull-lease overhead for solo developers.
- All distributed execution product cases carry `release: false` until scheduled for a post-Release-1 milestone.

### 2. Three-Plane Architecture & `HandlerWorkspaceMode`

- **Control + Data Plane (Cloud / Self-hosted):** `Gateway`, `State/DB/KV`, `S3`-compatible object storage, and a durable SQLite task/lease queue.
- **Execution Plane (`N` outbound-connected `kb-node` workers):** Nodes initiate outbound WSS control connections plus HTTPS artifact/snapshot streams (no inbound public ports required) and claim work via pull-leases fenced by monotonic `epoch` tokens.
- **Declarative handler workspace contract:** `ManifestV3` handler declarations (`cli.commands`, `rest.routes`, `sse.streams`, `ws.channels`, `workflows.handlers`, `webhooks.handlers`, `jobs.handlers`, `cron.schedules`) gain an optional `workspace?: 'none' | 'read' | 'write'` field resolved through `getHandlerWorkspaceMode(manifest, host, id)`.
  - `workspace: 'none'` handlers execute inside an isolated Control-Plane worker pool (never in-process inside the Gateway or Control-Plane process, preserving [ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md)) so Studio metadata, history, and approval routes remain responsive with `0` project nodes online.
  - When `workspace` is omitted, fallback derivation inspects effective handler permissions: `fs.write` or non-empty `shell.allow` resolves to `'write'`, `fs.read` resolves to `'read'`, and handlers without `fs`/`shell` grants resolve to `'none'`.

### 3. Project-Assigned Nodes & Zero "Space" Jargon in User UI

- On enrollment, each `kb-node` reports a hardware passport (`cpu`, `ram`, `disk`, `gpu`, supported runtime engines). Admins assign nodes to projects (for example GPU nodes to ML projects, high-RAM Sysbox nodes to PHP Docker stacks, lightweight nodes to React apps), preparing future quota slicing across shared projects.
- End-users see only **Projects, Agent Sessions, Workflows, Preview, and Commit**. Studio Shell does **not** expose "Space" bars, `Sleep/Wake` toggles, or `CPU/GPU` pickers.
- Within a project's node pool:
  - The mutable interactive workspace (`ctx.cwd`) keeps sticky single-node affinity, with failover from the last committed S3 revision on node `drain` or loss.
  - Clean-ref `workflow` and `cron` runs fan out in parallel across the project's assigned nodes.

### 4. Physical Capsule Split on `kb-node`, Zero Stack-Guessing & Plugin Independence

- **Zero stack-guessing by the platform:** The platform does not infer tech stacks or run magic buildpacks. In interactive sessions the Agent installs packages/dependencies/`docker-compose`; in deterministic `workflow.yaml` and `cron` runs the user explicitly specifies the image and build steps. `MaterializeWorkspaceRequest.installDeps` allows remote runtimes to pass `false`, disabling automatic `pnpm install` in `WorktreeWorkspaceAdapter`.
- **Two distinct OS capsules on `kb-node`:**
  1. *Project Command Runtime:* Sysbox rootless container (self-hosted nested `docker compose`) or Firecracker/Kata MicroVM (multi-tenant SaaS) with a persistent writable rootfs layer, isolated `dockerd` volume, and managed background tasks (e.g., long-running training scripts holding a sleep-prevention lease until exit or TTL).
  2. *Immutable Per-Plugin OS Cells:* Every plugin invocation (`@kb-labs/commit`, `@kb-labs/agents` controller, third-party plugins) executes in its own `--read-only --cap-drop=ALL` verified runner image (SHA-256 SRI + Ed25519 signature verified via `marketplace.lock`). Plugins never inherit an agent-mutated rootfs.
- **Fail-closed mount projection:** `createContainerExecutionSpec` rejects unrepresentable leading-wildcard patterns (`**/*.php`, `**/.git/**`, `*.json`, `/workspace/*.php`, traversal before normalization such as `src/../**/*.php`) with a typed error instead of collapsing them to `.`. Explicit workspace root grants (`.`, `**/*`, `/workspace`, `/workspace/**`) and static directory prefixes (`src/**/*.ts` → `src`) continue to work, and root `read-write` mounts record `protectedPaths` (`.git`, `.git/config`, `.git/hooks`, `.kb`, narrowed only when explicitly granted) which `DockerEnvironmentAdapter.start()` binds `readonly` after mounting `/workspace`.
- **Plugin independence & credential custody:** Plugins carry zero cloud/node branching (`0` `if (isCloud)`). `@kb-labs/agents` and `@kb-labs/commit` remain independent plugins operating on `ctx.cwd` and platform SDK DB/KV/storage. `git.push` and Draft PR credentials remain exclusively inside the Control-Plane vault, never persisted on `kb-node` disk.
- **Honest durability guarantee:** Durability covers **confirmed metadata revisions** (recorded in the Control-Plane DB only when a lease completes or drains with a revision) unless S3 object verification is explicitly enabled to verify the underlying snapshot object exists before acknowledgment.
- **Project-keyed streaming scope:** `sessionScope(ctx)` in `@kb-labs/agents` keys `SessionTransport` EventBus topics by `[tenantId, 'project:<projectId>']` whenever a non-`_platform` `projectId` is present (falling back to `'cwd:<resolvedCwd>'` only in legacy local calls), avoiding `/workspace` collisions across projects while keeping Control-Plane WS subscribers and remote-node publishers aligned.

### 5. `ADR-0063` Authority Continuity, Studio `'self'` CSP & Transparent Trust Model

- Resuming paused runs (for example approvals after >24h) revalidates live initiator/IdP claims or records an explicit audited continuation authorization by the approving operator; it never silently extends revoked or expired [ADR-0063](0063-pluggable-auth-adapters-and-project-rbac.md) grants.
- Studio does **not** use `<iframe sandbox>` for plugin UI. Instead, both `studio/app/server.js` and `services/gateway/app/src/studio/static.ts` enforce a strict `'self'` CSP (self-hosted fonts, nonce/same-origin bootstrap config, `HttpOnly; Secure; SameSite=Strict` cookies) paired with a transparent Trust Matrix disclosing that installing a Studio UI plugin grants frontend origin trust, plus a Permission Diff Gate on plugin updates.
- **Studio deployment topology across modes:** Local workspace development keeps the `rspack` dev server with HMR (`.kb/devservices.stand.yaml`); single-host installations (`kb-host`) keep in-process Gateway static serving (`services/gateway/app/src/studio/static.ts`); cloud deployments run `kb-studio` (`studio/app/Dockerfile`) as a separate stateless non-root read-only container behind a single-origin reverse proxy (`infra/nginx/cloud-gateway-studio.conf.tmpl`) that routes `/api/*`, `/auth/*`, `/hosts/*`, and `/plugins/*` directly to `kb-gateway` and `/*` to `kb-studio` with `KB_API_BASE_URL=/api/v1` — preserving strict `connect-src 'self'` and `SameSite=Strict` cookies while allowing zero-downtime Studio rollouts without restarting `kb-gateway` or disconnecting `kb-node` WSS sessions.

### 6. `@kb-labs/preview` Plugin + Isolated Registrable Domain

- Live previews are exposed explicitly via a dedicated `@kb-labs/preview` plugin (CLI commands exposed as MCP tools for Agents and Workflow steps, plus an `Apps → Preview` Studio page). The platform never auto-exposes arbitrary open ports.
- Gateway tunnels previews over an isolated registrable domain (`*.kbpreview.<domain>`) with host-only `SameSite=Strict` Studio cookies (`kb_access`, `kb_refresh`, `kb_csrf`) plus stripping any `__Host-*` cookies on the preview domain, project RBAC/token checks, and explicit TTL expiration.

### 7. Execution Residency, Admin Onboarding & SaaS One-Way Doors

- **Project residency & outage honesty:** Three explicit modes: `local-only` (hard lock for sensitive NDA projects — blocks cloud registration, sync, and telemetry), `prefer-local`, and `prefer-cloud` (**never** silently falling back to local on cloud outage; prompts `"Cloud unreachable — run locally?"`). Cloud metadata sync uses a strict allowlist and never uploads `.kb/**` or `.kb/kb.config.local.jsonc` (`S-404`).
- **Admin onboarding (`Administration → Nodes`):** Displays node pool health, `drain` controls, concise setup command, docs link, `$KB_ENROLL_TOKEN` environment snippet (keeping the raw secret out of LLM chat prompts), and `Copy prompt for Agent`.
- **SaaS readiness & licensing direction:** Stable `prj_<ulid>` identifiers and an immutable Control-Plane metering journal (active box-seconds, sleeping disk GB, LLM tokens measured only by Control Plane). Decouple `@kb-labs/sdk` and contracts from core runtime implementations to support Apache-2.0/MIT SDK and ecosystem plugins alongside core licensing decisions.

## Consequences

- **Positive:** Cloud/mobile execution can ship incrementally without slowing down local development or leaking infrastructure into plugins; handler routing avoids unnecessary node wake-ups; container mount projection fails closed on over-broad globs; remote agent streaming is collision-free under `/workspace`.
- **Negative / Trade-offs:** Remote nodes incur S3 delta upload latency on confirmed turn boundaries; admins maintain project-to-node assignments; Studio UI plugins remain a trusted frontend surface disclosed transparently rather than boxed inside iframes.
- **Wave breakdown:** Wave 1 delivers contracts, fail-closed mount containment, `sessionScope` project isolation, and `installDeps: false` opt-out (`S-420`). Subsequent waves implement `kb-node` pull-lease & admin UI (`S-421`), Control-Plane queue & mobile flows (`S-422`), persistent runtime & managed processes (`S-423`), `@kb-labs/preview` (`S-424`), and residency locks & `'self'` Studio CSP (`S-425`).
