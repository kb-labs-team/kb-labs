# KB Labs Threat Model

Last updated: 2026-12-21

## Scope & Attacker Model

`kb-labs-workspace` is a public source repository, so cloud deployments managed via `kb-labs-infra` are evaluated under a **100% white-box attacker model**: attackers are assumed to know every route, header name, middleware check, and CI workflow.

For the formal trust matrix (what the platform defends against vs. explicit non-goals for `in-process` / `worker-pool` cooperative governance), see [ADR-0061](../adr/0061-platform-trust-boundaries-and-capability-scoping.md).

## Automated coverage (CI)

| Vector | Tool | Schedule |
|--------|------|----------|
| pnpm policy, cooldown expiry, golden Dockerfiles | `security-policy` job | PRs touching supply-chain/Docker/security paths + daily + push to master |
| CVE in npm dependencies | `pnpm audit` | daily + manual dispatch |
| CVE in Go dependencies | `govulncheck@v1.1.4` | daily + push to master |
| Secrets in code / git history | `gitleaks` (SHA-256 verified) | daily + push to master |
| Injection patterns (TS/JS/Go) | `semgrep/semgrep:1.119.0` | daily + push to master |
| Info disclosure in HTTP responses | Semgrep (custom) | daily + push to master |

## 5-Persona Attacker & Reviewer Matrix

| Persona | Primary Attack Surface | Mitigations & Verification |
|---------|------------------------|----------------------------|
| **1. Linux / Container Engineers** | Container escapes, host bind-mounts (`/etc`, `/var/run/docker.sock`, `~/.ssh`, `~/.docker`, `~/.colima`, `~/.aws`, `~/.kube`), writable rootfs, fork/memory bombs, package-manager re-installs | `kb-sandbox-runner` runs as UID/GID `10001:10001` with `npm`/`npx`/`corepack`/`yarn`/`yarnpkg` removed. `DockerEnvironmentAdapter` enforces `--read-only`, `--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m`, `--memory=512m`, `--memory-swap=512m`, `--cpus=1`, `--ulimit=nofile=1024:1024`, `--pids-limit=256`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--network=none`, `--` positional separators, and `realpathSync` ancestor/descendant mount checks. |
| **2. AI Prompt-Injection Researchers** | Indirect prompt injection triggering `stdio` MCP execution, SSRF via MCP endpoints, DNS rebinding, redirect-to-IMDS, writes into `.kb/agents/`, secret leaks in tool output | Human-only `assertHumanOperator` fails closed in secured mode (blocking `api-token`, `platform-app`, `host-runner`, and `x-kb-auth-type: machine`). `assertSafeMcpTargetResolved` validates lexical + DNS-resolved IPs (blocking `0.0.0.0/8`, `100.64.0.0/10`, RFC1918, link-local, `fd00:ec2::254`, IPv4-compatible, NAT64), and both SSE/HTTP MCP transports enforce `redirect: 'error'`. Mutating FS tools block `.kb/agents/` writes, and tool/shell subprocesses receive sanitized environments. |
| **3. Senior AppSec / Burp Engineers** | Cross-tenant session IDOR, predictable session IDs, path/symlink traversal in adapters & tools, `fast-glob` injection, SQL pagination DoS, dynamic `import()` during plugin inspection, manifest-only integrity drift | `SessionManager` uses `crypto.randomBytes(8).toString('hex')` and stamps/filters `tenantId`. `validatePath`, `AgentWorkspaceAdapter`, and `FilesystemStorageAdapter` canonicalize paths and block escaping symlinks. `SecureStorageAdapter` rejects `//` and matches segment boundaries. `loadAdapterManifestStatic` eliminates `await import()` with bounded static parsing (`2 MB`, depth `32`, sticky regex, unsafe-key reviver). Whole-package tree SHA-256 integrity is unified across TS (`core-discovery`, `extension-store`, `marketplace-core`, `marketplace-npm`) and Go (`kb-create`) and fails closed on read errors. |
| **4. Nuclei / LLM-Drainer Bots** | Automated token/endpoint spraying, unauthenticated host registration, ReDoS on tool-output secret redaction, unbounded query limits, supply-chain 0-day packages | Gateway loopback checks use socket peer address and `trustProxy` defaults to `'loopback'`; `kbl_pat_*`, `kbl_app_*`, `kbl_host_*` principals are separated. `tool-secrets.ts` bounds `private-key` and `aws-secret-key` regexes (< 25 ms on 1 MB unmatched PEM). SQLite analytics clamps `limit` to `[1, 10_000]` and `offset >= 0`. Supply-chain installs enforce 7-day `minimumReleaseAge: 10080`, `strictDepBuilds: true`, and `blockExoticSubdeps: true`. |
| **5. HN Architectural Skeptics** | "Why not Node `vm` / `worker_threads` / WASM?", cooperative vs adversarial trust boundaries, security policy transparency | See **Isolation Architecture Rationale** below and [ADR-0061](../adr/0061-platform-trust-boundaries-and-capability-scoping.md). `local` mode (`in-process` / `worker-pool`) is explicitly documented as cooperative governance for trusted machines — **not** an OS sandbox against hostile JS. |
| **6. Artifact XSS & Artifact-Chain Attackers** | Stored XSS in workflow/plugin/viewer artifacts (`javascript:`, `data:`, SVG `<script>`/`<foreignObject>`, markdown image exfiltration), ZIP bombs, LibreOffice `.docx` external-link LFI/SSRF, symlink escape on artifact read/write/list, prototype traversal in expressions, `::kb-output::` spoofing, loader env injection across steps | See **Artifact & Multi-Step Artifact-Chain Security** below (`S-381.6`, `S-384.5`, `S-385.3`). |

## Isolation Architecture Rationale

KB Labs deliberately chose **hardened OCI containers + pluggable `IEnvironmentProvider` (e.g. `gVisor` / `Firecracker`)** for untrusted multi-tenant execution instead of Node.js `vm`, `worker_threads`, or WASM-only sandboxing:

- **Why not Node `vm` or `worker_threads`?** V8 isolates and Node's `vm` module are explicitly not security boundaries against hostile code: prototype pollution, inspector/addon access, shared process memory/GC side channels, and frequent V8 escape CVEs allow escaping to the host Node process. They remain useful only as cooperative isolation in `local` mode for trusted developer plugins.
- **Why not WASM-only?** Real-world developer tooling and KB Labs plugins rely heavily on native Node APIs, child processes (`git`, `tsc`, test runners), and existing npm packages. Forcing a pure-WASM ABI would exclude most of the ecosystem while still requiring a host-call security boundary for filesystem/network/process capabilities.
- **Why hardened OCI + pluggable `IEnvironmentProvider`?** Standard hardened containers (non-root UID `10001`, read-only rootfs, dropped capabilities, `no-new-privileges`, seccomp/cgroup limits, `network=none`, stripped package managers) provide practical process/filesystem/network isolation with full Node compatibility today. Because the execution runtime sits behind the `IEnvironmentProvider` interface, operators requiring kernel-level multi-tenant isolation against hostile code can plug in `gVisor` (`runsc`) or `Firecracker` microVMs without changing plugin contracts or platform code.

## Disclosure & Security Contacts

- Private security reports: **GitHub Security Advisories** (preferred) or `kirillBaranovJob@yandex.ru`
- RFC 9116 machine-readable metadata: `/.well-known/security.txt` (maintained on public web deployments alongside [SECURITY.md](../../SECURITY.md))

## Manual review vectors

### 1. Auth bypass — Gateway loopback guardrail & proxy headers

**Risk:** `auth.enabled = false` is allowed only on loopback requests, and rate-limiting / audit logs depend on client IP accuracy. If Gateway blindly trusts `X-Forwarded-For` from direct non-loopback peers or edge Nginx appends `$proxy_add_x_forwarded_for` without stripping spoofed headers, attackers can spoof source IPs or forge internal headers.

**What to check:**
- `services/gateway/app/src/auth/` — loopback detection uses the actual socket peer address, not forwarding headers.
- `services/gateway/app/src/server.ts` — `trustProxy` defaults to `'loopback'` (overridable via `GATEWAY_TRUST_PROXY`), never unconditional `true`.
- Edge Nginx (`kb-labs-infra`) overwrites `X-Forwarded-For` and `X-Real-IP` with `$remote_addr` and clears `Forwarded`, `X-Forwarded-Host`, `x-internal-secret`, and `x-kb-internal-secret`.
- `isPlatformPublicRoute` keeps widget/static allowances restricted strictly to `GET` / `HEAD`.

### 2. Four principals & token separation

**Risk:** Confused-deputy escalation if API tokens, registered apps, or host runners can perform human-only approvals or bypass governance.

**What to check:**
- **Human Browser Session** (`HttpOnly` cookie + CSRF): sole principal allowed for `operatorOnly` / `canApprove` actions and account/app management.
- **Personal Access Token** (`kbl_pat_*`): inherits user RBAC; denied on `/auth/tokens*`, `/auth/sessions*`, `/auth/password/change`, and `operatorOnly` decisions.
- **Platform App** (`kbl_app_*`): uses the plugin `PermissionSpec` manifest model and must traverse `applyPluginGovernance` on `/platform/v1/:adapter/:method`.
- **Host Runner** (`kbl_host_*`): enrolled via authenticated/one-time enrollment (never unauthenticated `POST /hosts/register`), scoped to `(namespaceId, hostId)`.

### 3. Plugin capability governance & transparent `ExecutionScope`

**Risk:** Plugins receive a `platform` object scoped by `applyPluginGovernance` (`core/plugin-runtime/src/platform/pipeline.ts`). Missing prefixing or leaked raw adapters allow cross-tenant, cross-project, or cross-plugin reads and writes.

**What to check:**
- `ExecutionScope` (`{ tenantId, projectId, userId, actorType, principalId }`) flows through cache/state, KV, document DB, storage, vector store, and event bus wrappers.
- Adapters transparently prepend prefixes on writes/queries and strip them on reads/`list`/`scan`/`search`; `sys__*` and `auth:*` are reserved.
- Untrusted third-party plugins and multi-tenant SaaS workloads run in `container` mode (`kb-sandbox-runner`), not `in-process` / `worker-pool`.

### 4. Internal daemon perimeter (`x-internal-secret` & loopback)

**Risk:** Direct access to `rest-api` (`:5050`), `marketplace` (`:5070`), `state-daemon` (`:7777`), `workflow-daemon` (`:7778`), or `mcp-daemon` (`:7779`) bypassing Gateway auth, DNS rebinding, or CSWSH on WebSocket upgrades.

**What to check:**
- Internal daemons bind to `127.0.0.1` by default (container networks stay `internal: true`).
- No wildcard `CORS: *` on authenticated or local daemon endpoints; fail-closed `readForwardedIdentity` / `x-internal-secret` verification.
- WebSocket `upgrade` enforces `Origin` validation and Gateway authentication before resolving or starting runtimes.

### 5. Agents, MCP, child-process environment & secret redaction

**Risk:** Prompt injection invoking unapproved `stdio` MCP commands, SSRF via MCP test endpoints, leaking `GATEWAY_INTERNAL_SECRET` / `KB_HOST_CONTROL_TOKEN` into agent or plugin subprocesses, or emitting secrets in logs/SSE/analytics.

**What to check:**
- `operatorOnly` approval gate on all MCP, plan, and write/shell confirmations.
- Child processes receive a sanitized environment without platform control secrets or dynamic linker overrides (`LD_PRELOAD`, `NODE_OPTIONS`).
- Secret redaction detects `kbl_pat_*`, `kbl_app_*`, `kbl_host_*`, JWTs, Bearer headers, and PEM keys before persistence or streaming.

### 6. White-box cloud edge, Marketplace Registry & CI/CD

**Risk:** Path traversal or unescaped rendering on public docs/web sites, MDX expression execution from untrusted package READMEs, handle squatting or DoS on Marketplace Registry, shell injection or TOFU SSH in GitHub Actions workflows.

**What to check:**
- Docs `/api/search-index` enforces an explicit locale allowlist; `SearchModal` uses React `<mark>` nodes (no `dangerouslySetInnerHTML`).
- Public web Marketplace package pages neutralize MDX JSX/JS expressions, ESM `import`/`export`, raw HTML, and `javascript:`/`data:text/html` links in remote READMEs.
- Registry binds each `authorHandle` to its owning `authorNamespaceId`, allowlists `updateMeta` fields, bounds `?q=`, validates addresses across all methods, and caches `resolveIdentity` with mutation invalidation.
- CI workflows (`preview*`, `deploy*`, `kb-deploy-apply`, `provision-tenant`) validate inputs via `env:`, block fork code from secrets, pin SSH host keys, and use `environment:` gates.

### 7. Supply-chain cooldown & package installers

**Risk:** Drift between monorepo cooldown policy (`pnpm-workspace.yaml`) and runtime installers (`kb-create`, `extension-store`) allowing 0-day malicious npm releases or unverified artifacts.

**What to check:**
- Monorepo, `tools/kb-create/v2/artifacts/pnpm.go`, and `extension-store` enforce the same 7-day `minimumReleaseAge: 10080` policy, strict build allowlists, and `trustPolicy: no-downgrade`.
- Production Dockerfiles pin audited base image digests (`@sha256:...`).

### 8. Artifact & Multi-Step Artifact-Chain Security

**Risk:** Untrusted workflow outputs, agent artifacts, imported architecture ZIPs, and plugin manifest links can carry stored XSS (`javascript:`, `data:`, SVG `<script>`/`<foreignObject>`, zero-click markdown image beacons), exploit multi-step handoffs (symlink escapes, prototype-chain expression lookups, `::kb-output::` status spoofing, loader env injection via interpolated step env), or trigger SSRF/LFI during Office-to-PDF conversion.

**Controls enforced:**
- **Studio & Viewer rendering boundaries:** `LinkViewer` and `PluginStatusStrip` restrict links to safe `http:`/`https:` URLs (plus single-slash relative paths in `LinkViewer`) rejecting control/bidi chars and backslashes; `UIJsonViewer` renders syntax-highlighted JSON as pure React `<span>` nodes (zero `dangerouslySetInnerHTML`); `UIMarkdownViewer`/`MarkdownViewer` block external inline `<img>` tags by default; `plugins/viewer` sanitizes rendered Mermaid SVGs (`sanitizeDiagramSvg`) stripping active tags, `on*` handlers, unsafe `foreignObject` children, non-fragment `href`/`xlink:href`/`src`, and external CSS `url(...)` references.
- **Archive & Office import chain:** `plugins/viewer` `import-handler` validates both declared and actual decompressed byte totals (`MAX_FILE_BYTES = 30 MB`, `MAX_TOTAL_BYTES = 100 MB`); `convert-handler` restricts LibreOffice conversion strictly to magic-byte-verified `.doc` (OLE) / `.docx` (ZIP) files, rejects `TargetMode="External"` / `<!ENTITY` / `xi:include` in `.rels` XML, and runs `soffice` with hardened flags and a minimal sanitized `env`.
- **Multi-step workflow & agent artifact handoffs:** `FileSystemArtifactClient` enforces `lstat` + canonical `realpath` containment across `produce`, `produceAtomic`, `consume`, `stream`, and `list`; `expressions.ts` uses `Object.hasOwn` and blocks `__proto__`/`constructor`/`prototype` lookups and mutation; `builtin:shell` anchors `::kb-output::` markers to column 0, caps marker size (`1 MB`), strips prototype keys, preserves `ok`/`exitCode`/`stdout`/`stderr`, and scrubs dangerous loader/secret env keys alongside `worker.ts`; `SessionArtifactStore` enforces single-segment `sessionId`/`name` validation and rejects symlinked session directories.
