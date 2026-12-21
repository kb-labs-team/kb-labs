# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| latest  | ✓         |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Preferred channels:
- **GitHub Security Advisories** (private vulnerability reporting on this repository)
- Email: **kirillBaranovJob@yandex.ru**
- RFC 9116 metadata: `/.well-known/security.txt` (on public deployments)

Include:
- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (optional)

We will acknowledge your report within **48 hours** and aim to release a fix within **14 days** for critical issues.

## Supported Deployment Models & Trust Boundaries

| Model | Trust boundary | Notes |
| ----- | -------------- | ----- |
| `local` mode (`in-process` / `worker-pool`) | Cooperative capability governance | Single-developer trusted machine. Prevents accidental cross-plugin collisions and undeclared capability access; **not** an OS sandbox against hostile arbitrary JavaScript. |
| `secured` mode + `container` execution | Multi-user / multi-tenant isolation | Required for untrusted third-party plugins, remote teams, and cloud SaaS deployments. Uses hardened `kb-sandbox-runner` OCI containers (UID `10001`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--network=none`, memory/CPU/PID/ulimit caps, package managers removed), four distinct principals, and platform-owned `ExecutionScope` prefixing. Operators requiring kernel-level isolation can plug in `gVisor` or `Firecracker` behind `IEnvironmentProvider`. See [ADR-0061](docs/adr/0061-platform-trust-boundaries-and-capability-scoping.md) and the [Threat Model](docs/security/threat-model.md). |

## Supply-Chain Policy

Package installation enforces a 7-day release-age cooldown (`minimumReleaseAge: 10080`), strict dependency build allowlists (`strictDepBuilds: true`), exotic subdependency blocking (`blockExoticSubdeps: true`), deterministic whole-package tree SHA-256 integrity verification (unified across TypeScript and Go, failing closed on error), and signature verification for Marketplace Registry artifacts. `kb-create update` backfills and enforces these policies on existing installations. Security exceptions require an explicit, time-bounded manual PR with advisory reference.

## Scope

In scope:
- Authentication and authorization bypasses across Gateway, internal daemons, WebSocket, and MCP
- White-box cloud edge vulnerabilities (public sites, Registry API, Nginx, CI/CD workflows)
- Remote code execution, command injection, path traversal, and SSRF
- Data exposure or cross-tenant/cross-project isolation failures via API, Gateway, or adapters
- `container`-mode sandbox escapes
- Supply-chain and dependency vulnerabilities with confirmed exploitability

Out of scope:
- Malicious third-party plugins deliberately run in cooperative `in-process` or `worker-pool` mode (use `container` mode for untrusted code)
- Issues in third-party adapters not maintained by KB Labs
- Vulnerabilities requiring physical access
- Social engineering attacks

## Disclosure Policy

We follow responsible disclosure. Once a fix is released, we will publish a security advisory crediting the reporter (unless anonymity is requested).
