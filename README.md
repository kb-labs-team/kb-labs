<h1 align="center">KB Labs</h1>

<p align="center">
  <strong>Self-hosted agentic infrastructure you own.</strong>
  <br />
  One local MCP endpoint, a unified capability gateway, scoped agent permissions, and plugins you can inspect and share.
</p>

<p align="center">
  <a href="https://kblabs.ru">Website</a> ·
  <a href="https://docs.kblabs.ru">Documentation</a> ·
  <a href="https://kblabs.ru/en/install">Install</a> ·
  <a href="https://kblabs.ru/en/changelog">Changelog</a> ·
  <a href="https://kblabs.ru/en/roadmap">Roadmap</a> ·
  <a href="https://discord.gg/kblabs">Discord</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@kb-labs/cli-bin?activeTab=versions"><img src="https://img.shields.io/npm/v/%40kb-labs%2Fcli-bin?label=stable" alt="Stable release"></a>
  <a href="https://www.npmjs.com/package/@kb-labs/cli-bin?activeTab=versions"><img src="https://img.shields.io/npm/v/%40kb-labs%2Fcli-bin/canary?label=canary" alt="Canary release"></a>
  <a href="https://github.com/kb-labs-team/kb-labs/actions/workflows/ci.yml?query=branch%3Amaster"><img src="https://github.com/kb-labs-team/kb-labs/actions/workflows/ci.yml/badge.svg?branch=master" alt="CI"></a>
  <a href="https://github.com/kb-labs-team/kb-labs/actions/workflows/e2e-platform.yml?query=branch%3Amaster"><img src="https://github.com/kb-labs-team/kb-labs/actions/workflows/e2e-platform.yml/badge.svg?branch=master" alt="Workflow E2E"></a>
</p>

<p align="center">Apache-2.0 · Self-hosted · SQLite defaults</p>

![A KB Labs workflow running in Studio, with every agent step visible in real time](docs/assets/workflow-in-progress.png)

## Quick start

Install `kb-create`, then run it bare:

```bash
curl -fsSL https://kblabs.ru/install.sh | sh
kb-create
```

Running bare `kb-create` in a terminal opens an interactive preset picker with five starting configurations (`ai-control-plane`, `custom-plugins`, `git-release`, `team-gateway`, and `minimal`). Defaults use SQLite and local filesystem storage, so no Docker daemon is required to boot.

- API keys are optional during setup. Pressing Enter skips the prompt so you can still open Studio or connect an external MCP client right away.
- Studio opens automatically when setup finishes (pass `--no-open` or set `KB_NO_OPEN=1` to skip).
- Every non-trivial operation writes a redacted local record to `<dataDir>/logs/kb-create.jsonl` (mode `0600`) for troubleshooting without leaving your machine.
- In non-interactive shells or CI, pass explicit flags such as `kb-create install --preset ai-control-plane` or `--scenario`, `--components`, `--index`, and `--json`. Bare `kb-create` prints help and exits `0` when stdin is not a TTY.

→ [Installation guide](https://kblabs.ru/en/install)

## What it does

### Connect Claude Code, Cursor, or Codex over one local MCP endpoint

Point your IDE or CLI agent at one local MCP URL instead of wiring separate servers and `.env` tokens for each tool. When an exposed tool catalog grows past 32 tools, the endpoint switches to bounded search and call so agent context stays compact.

### Unified Capability Gateway

Give each service an `APP_ID` and a scoped `kbl_app_*` token. LLM calls, embeddings, vector search, file storage, cache, database access, logs, and analytics route through one gateway. Swap OpenAI for Anthropic or SQLite for Qdrant in one config line without editing service code.

### Capability-scoped agent security

Containers isolate a filesystem. They do not stop a valid token inside the container from hitting production. In KB Labs, every plugin declares its env, network, shell, filesystem, and quota permissions in a `kb.plugin/3` manifest. Human RBAC defines what a user can do, and personal agent tokens (`kbl_pat_*`) grant at most the owner's rights, often scoped to specific plugins (`agent perms <= user perms`). For untrusted third-party code, hardened OCI containers (`kb-sandbox-runner`, UID `10001`, `--read-only`, `--cap-drop=ALL`, `--network=none`) remain available as optional defense-in-depth in `secured` + `container` mode.

### Self-growing 2-click plugin ecosystem

Official Release 1 plugins include `agents`, `mind`, `review`, `commit`, and `release`. When you need a custom tool, ask your agent to write a plugin with CLI, Studio UI, and MCP support. Review its declared permissions, approve it, and share it with a teammate in 2 clicks.

## How KB Labs compares

| Tool | What it is built for | How KB Labs differs |
| --- | --- | --- |
| **Vercel Agentic Infrastructure & cloud platforms** | Managed cloud hosting, serverless compute, and hosted AI gateways. | KB Labs runs self-hosted on your laptop or VPS with SQLite defaults and a single Apache-2.0 codebase. Its gateway covers storage, vectors, cache, DB, logs, and analytics alongside LLMs. |
| **Claude Code, Cursor, OpenHands** | Individual coding agents and editors operating on a workspace or sandbox. | KB Labs sits underneath as a shared control plane: one MCP endpoint, `kb.plugin/3` capability manifests, scoped `kbl_pat_*` tokens, approvals, and repeatable team workflows across repos. |

**When you don't need KB Labs:** For a quick solo prototype on a weekend, Claude Code or Cursor alone is simpler. Use KB Labs when multiple agents, repos, or teammates need shared tools, scoped credentials, and repeatable workflows.

## We run KB Labs on KB Labs

- [`task-to-pr`](.kb/workflows/task-to-pr.yaml): issue or ClickUp task, plan approval, implementation, review and QA loops, CI, final approval, and merge.
- [`release-prepare`](.kb/workflows/release-prepare.yml): preview, checks and build, approval, changelog and versions, commit and tag, and CI publish.

<p>
  <img width="49%" src="docs/assets/commit-plugin-ui-example.png" alt="Commit plugin grouping changes into reviewable conventional commits">
  <img width="49%" src="docs/assets/release-manager-ui-example.png" alt="Release Manager planning and publishing a monorepo release">
</p>

→ [Product demo](https://kblabs.ru/en/demo) · [Documentation](https://docs.kblabs.ru)

## Release status

| Capability | Status |
| --- | --- |
| Local & VPS runtime, SQLite/filesystem defaults, `kb-create` preset setup | `Release 1` |
| Auto-MCP endpoint, Unified Capability Gateway (`APP_ID` + `kbl_app_*`) | `Release 1` |
| `kb.plugin/3` manifests, RBAC + scoped `kbl_pat_*`, official plugins (`agents`, `mind`, `review`, `commit`, `release`) | `Release 1` |
| Optional hardened OCI sandbox (`kb-sandbox-runner` in `secured` + `container` mode) | `Release 1` |
| SSO, elastic cloud compute, and managed team hosting | `Release 2` / `Cloud` |

| Operational signal | Status |
| --- | --- |
| Production and documentation | [![Deploy](https://github.com/kb-labs-team/kb-labs/actions/workflows/deploy.yml/badge.svg?branch=master)](https://github.com/kb-labs-team/kb-labs/actions/workflows/deploy.yml?query=branch%3Amaster) |
| Node.js | One major version, declared in root `package.json` `engines.node` (`24.x`). |

→ [CI/CD reference](docs/ci-cd.md)

## Privacy and telemetry

Installer telemetry is **off by default**. There is no global endpoint, and nothing leaves your machine unless a caller passes both explicit consent and a destination URL. You can read the entire implementation in [`tools/kb-create/v2/telemetry/telemetry.go`](tools/kb-create/v2/telemetry/telemetry.go) (**71 lines**).

Even when explicitly enabled, setting `DO_NOT_TRACK=1` or `KB_TELEMETRY=0` disables telemetry completely.

Local CLI operation records are written to `<dataDir>/logs/kb-create.jsonl` with mode `0600` and redacted error causes. They stay on your disk unless you choose to share them.

## Security

Report vulnerabilities privately through GitHub Security Advisories or email [security@kblabs.dev](mailto:security@kblabs.dev). Do not open public issues for security findings.

See [SECURITY.md](SECURITY.md) for trust boundaries, supply-chain policy, and disclosure timelines, plus [ADR-0061](docs/adr/0061-platform-trust-boundaries-and-capability-scoping.md) and the [Threat Model](docs/security/threat-model.md).

## Contributing

For a clean checkout, install Node.js 24.x, Corepack, and Go 1.25 or newer (the Go tools select toolchain 1.26.12). The repository pins `pnpm@11.4.0` and `scripts/dev-stand.sh` invokes it through Corepack.

```bash
scripts/dev-stand.sh setup
```

`setup` installs frozen dependencies, builds the Go tools and workspace, and starts the local development stand. Later, use `scripts/dev-stand.sh start` to restart without rebuilding, and `status` or `stop` to manage it. Pass `--net-offset N` (or set `KB_DEV_STAND_NET_OFFSET`) to isolate a parallel stand.

After setup, `pnpm dev:start`, `pnpm dev:status`, `pnpm dev:restart`, `pnpm dev:stop`, and `pnpm dev:logs [service]` manage the same stand.

See [CONTRIBUTING.md](CONTRIBUTING.md), [open issues](https://github.com/kb-labs-team/kb-labs/issues), [`AGENTS.md`](AGENTS.md), and [`docs/adr`](docs/adr).

## License

All source code in this repository is licensed under the [Apache License, Version 2.0](LICENSE).

Use of the **KB Labs** name, logo, and wordmarks is covered by [TRADEMARK.md](TRADEMARK.md).

<p align="center">Built by <a href="https://k-baranov.ru">Kirill Baranov</a></p>
