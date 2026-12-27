# Architecture Layers and Dependencies (`L0..L7`, `T1`, `T2`)

This standard defines the canonical dependency graph for the KB Labs monorepo. Every rule here is enforced through three layers (**Triple Lock**): this document, scoped layer `AGENTS.md` files, and mechanical checks in `devkit.yaml` / `scripts/checks/*`.

## 1. Layer Model

Dependencies flow **strictly downward**. Reverse imports, cross-service shortcuts, and undocumented sibling dependencies are forbidden.

| Layer | Purpose | Workspace Packages / Paths | Forbidden Dependencies |
|---|---|---|---|
| **`L0`** — Foundation & Pure Contracts | Types, `I*` ports, `ErrorEnvelope`, redaction, policies, IPC protocol, config, brokers | `core/{types,contracts,plugin-contracts,policy,tenant,retry,sys,ipc,config,resource-broker,state-broker,platform}` | `L1..L7`, adapters, services, `@kb-labs/sdk`, `@kb-labs/shared-testing*` |
| **`L1a`** — Runtime & Sandbox Subsystems | Discovery, registries, workspaces, bundles, LLM router, sandbox, execution backends | `core/{discovery,registry,project-registry,workspace,bundle,extension-store,llm-router,sandbox,plugin-execution,plugin-runtime,plugin-execution-factory}` | `L1b`, `L2..L7`, `@kb-labs/sdk`, `@kb-labs/shared-testing*` |
| **`L1b`** — Sole Assembly Owner | Only package permitted to construct execution backends (`@kb-labs/plugin-execution-factory/construct`) | `core/runtime` | `L2..L7`, `@kb-labs/sdk`, `@kb-labs/shared-testing*` |
| **`L2a`** — Public Extension SDK | Public versioned contracts for plugins and adapters | `sdk/{sdk,platform-client}` (target split: `sdk`, `studio-sdk`, `sdk-testing`, `platform-client`) | `L3..L7` in runtime `dependencies` |
| **`L2b`** — Internal Platform Shared Kits | Internal helpers for `L4` (`cli/*`, `services/*`) and test doubles (`devDependencies` only above `L0`/`L1`) | `shared/{cli-ui,command-kit,daemon,http,perm-presets,tool-kit}`, test-only: `shared/{testing,testing-platform,testing-e2e}` | Never import runtime `shared/*` from `plugins/*` or `adapters/*`; never import `shared/testing*` from any `core/*` |
| **`L3`** — Pluggable Adapters | Dynamic implementations of `L0` ports loaded via `kb.adapter.manifest` and `.kb/kb.config.jsonc` | `adapters/*` (`27` packages) | `L4..L7`, sibling `adapters/*` (`L3 -> L3`) |
| **`L4a`** — Control & Execution Services | Long-running daemons and HTTP/WS/MCP APIs (`gateway` is the public ingress) | `services/*/*` (`11` domains / `35` packages) | `L5..L7` compile-time imports, direct `adapters-*` inside `core`/`api` |
| **`L4b`** — Platform CLI | The `kb` binary, system commands, and scaffolding engine | `cli/{contracts,runtime,commands,bin}` + `cli/scaffold/{contracts,core,entry}` (`7` packages) | `L5..L7` compile-time imports |
| **`L5`** — Sealed Plugins | Strictly **1 plugin = 1 package** containing contracts, core, CLI, REST, jobs, and Studio MF UI | `plugins/<id>` (official pool: `mind`, `agents`, `commit`, `release`, `ops`, `analytics`; internal/ecosystem alongside) | `L0`/`L1`/`L2b`/`L3`/`L4` internals; import only `@kb-labs/sdk` and declared `peerDependencies` |
| **`L6`** — Studio Host & Native Shell | Web SPA, UI Kit, federation host, and Tauri v2 desktop wrapper | `studio/{ui-core,ui-kit,event-bus,hooks,data-client,federation,plugin-tools,devtools,app,native}` | Node builtins in browser bundles, direct plugin server imports |
| **`L7`** — Product Sites & Templates | Marketing/docs sites (`defaultBuild: false`), demo gateway, scaffolding templates | `sites/{web,demo-gateway}`, `templates/*` | Internal platform runtime coupling |
| **`T1`** — Go Tooling & DevKit | Operational/CI/installer Go binaries (`clikit` is the sole shared Go foundation) | `tools/{clikit,kb-devkit,kb-dev,kb-create,kb-deploy,kb-monitor,kb-env,kb-journey}` + `infra/devkit` | Cross-importing sibling Go CLI modules outside `tools/clikit` |
| **`T2`** — Verification & Infra | Live E2E, Go/YAML Journey suites, production deployment stacks | `e2e/*`, `tools/kb-journey/suites/*`, `kb-labs-infra` | Mocks of KB Labs APIs/UI/WS inside `e2e/**` or `tools/kb-journey/**` |

## 2. Formal Exception: Service-Owned Studio Remote

A first-party service may own a federated Studio UI package (`services/<domain>/studio`, e.g. `services/workflow/studio` under ADR-0072) categorized as `service-studio-plugin` in `devkit.yaml`. It may import sibling `services/<domain>/{constants,contracts}` while keeping browser-safety guarantees and using `@kb-labs/studio-ui-kit` primitives.

## 3. Internal Sub-DAGs

1. **`services/<domain>/`:** `constants` → `contracts` → `core` / `engine` → `api` / `runtime` → `app` / `daemon` (`src/bootstrap.ts` with `makeAssemblyHook`).
2. **`plugins/<id>/src/`:** `contracts/` → `core/` → `{ cli/, rest/, jobs/, studio/ }` → `manifest.ts` / `index.ts`. Browser code under `src/studio/**` must never import `src/cli/**`, `src/rest/**`, `src/jobs/**`, or Node-only `src/core/**`.
3. **`studio/`:** `ui-core` → `ui-kit` → `{ event-bus, hooks }` → `{ data-client, federation, plugin-tools, devtools }` → `app` / `native`.
4. **`tools/` (Go):** `tools/clikit` → sibling Go CLI modules. Process-group/session spawning (`Setpgid`/`Setsid`) and Job Objects must go through `github.com/kb-labs/clikit/proc/child`.

## 4. Dependency Hygiene Rules

- Use `workspace:*` for every internal workspace dependency; never use `link:` or pinned internal versions.
- Never import `@kb-labs/shared-testing*` or `@kb-labs/sdk` into any `core/*` package (`L0`, `L1a`, `L1b`).
- Treat every package under `plugins/` as a sealed plugin; plugin Studio code uses only `@kb-labs/sdk`, `@kb-labs/studio-ui-kit` (via SDK re-exports or declared peer), and contracts.
- Never add entries to `scripts/checks/boundary-exceptions.json` or `scripts/checks/e2e-mock-burnlist.json` to silence new violations.
