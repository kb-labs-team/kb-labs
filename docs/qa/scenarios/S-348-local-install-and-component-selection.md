---
id: S-348
title: Local install — keep the CLI and choose optional components
persona: solo-developer
area: install
priority: P0
status: planned
release: true
modes: [local]
surfaces: [cli, studio, api, agent]
---

## User value

A solo developer installs KB Labs locally without creating a user account,
keeps the CLI in every installation, and selects only the optional workflow,
MCP, and Studio capabilities they want to use.

## Prerequisites

- [ ] A supported macOS or Linux machine with the released installer available.
- [ ] Eight empty platform roots and a clean user home for each install.
- [ ] A registered local project for profiles that include Workflow, MCP, or Studio.
- [ ] In each MCP profile, the project has the installed `@kb-labs/commit` plugin and a prepared commit plan from the deterministic fixture handoff.

## Steps

| # | Action | Expected |
|---|---|---|
| S-348.1 | In each clean user home, set `NPM_CONFIG_REGISTRY` to the package-registry URL and run the interactive install without `--registry`. Choose local access. On eight isolated roots, select respectively no optional components, each component alone, each pair of components, and all three. | Every install completes without requesting or creating a human account. When `--registry` is omitted, the installer uses `npm_config_registry` when set, otherwise `NPM_CONFIG_REGISTRY`; an explicit `--registry` takes precedence over either environment variable. The resolved plan and result identify the selected optional components; required internal dependencies may also be installed from the selected registry. No unselected optional capability is exposed by the resulting platform. |
| S-348.2 | In each installed platform, run `kb-create doctor --platform-root "$PLATFORM_ROOT" --json`, `kb --version`, and `kb auth status --json` without logging in | Doctor reports the installed host running and reachable. The CLI prints its version and exits 0 for every profile. Auth status is a valid success envelope with `data.sessions[0].authenticated: false`; no user session is required. |
| S-348.3 | In each installed local platform, request `GET /auth/me` from loopback without an Authorization header | HTTP 200 returns the local identity (`userId` or `handle` is `local-admin`). The response does not imply a human login or disclose a generated administrator credential. |
| S-348.4 | While an unrelated process holds the historical Workflow port 7778, compare the eight install results. In the workflow-only profile, run the success and catalogued-failure workflow fixtures. In the MCP profiles, initialize the registered project's MCP endpoint, confirm `kb-labs-commit__commit_plan_show` is listed, and call it with `{ "json": true }`. In the Studio-only profile, open Studio and select the registered project. In the profile with all three selected, run both workflow fixtures and inspect their run details in Studio. | CLI remains available in all eight profiles. The occupied 7778 port does not block install or host startup: each profile uses only its selected Gateway origin as the external listener, while host and project-runtime modules use ephemeral loopback addresses. Workflow commands and project workflow health are available only in the workflow profiles. In MCP profiles, the tool declared by the installed Commit plugin manifest returns non-empty plan data with `hasPlan: true`, including the prepared `planId` and `planPath`; the result data matches `kb commit plan show --json`. Studio-only opens the selected project's dashboard and lets the user select that project. When Workflow and Studio are selected together, Studio shows the successful run as successful and the failing run as failed with its catalogued error. Selecting all three exposes all three capabilities together. An omitted capability has no reachable endpoint or UI entry. |
| S-348.5 | With `OPENAI_API_KEY` and native build tools unset, install the CLI-only local profile from the platform candidate using its configured Marketplace source, register the fixture project, run `kb adapter list --json` and `kb-create doctor --platform-root "$PLATFORM_ROOT" --json`, then exercise SQLite analytics and document storage; inspect the SQLite dependency version and build policy in the installed package graph | Installation automatically provisions declared default adapter packages from Marketplace before host startup; it does not prompt for an API key, adapter configuration, or manual adapter installation. Marketplace provenance identifies each resolved default package's source, version, and integrity. Adapter and plugin package roots, plus packages used only by those extension artifacts, are absent from the platform candidate's package artifacts and sealed platform package graph. Shared packages required by the platform remain there, including SDK/core runtime packages, even when extensions also use them. The declared local defaults resolve without external adapter services: `storage` is `@kb-labs/adapters-fs`; `documentDatabase` is `@kb-labs/adapters-sqlite`; `kvStore` is `@kb-labs/adapters-sqlite/kv`; `analytics` is `@kb-labs/adapters-analytics-sqlite`; `eventBus` is `@kb-labs/adapters-eventbus-cache`; `cache` is the local StateBroker; `logger` is Pino; `logs` is `HybridLogReader`; and `vectorStore` is `@kb-labs/adapters-sqlite/vector-store`. The pinned `better-sqlite3@13.0.3` uses its bundled native binary and completes real read/write operations without running a native build or requiring compiler tools. The exact-version build policy skips pnpm's injected node-gyp build for this verified pin while retaining the existing package-wide build approval for other versions. `llm` is `@kb-labs/adapters-openai` and `embeddings` is `@kb-labs/adapters-openai/embeddings`; both rows report `credentialsStatus: "missing"` and `missingCredentials: ["OPENAI_API_KEY"]`. Doctor exits 0 with `ok: true`, reports warning-severity missing-credential findings for both OpenAI capabilities, and exposes no secret value. OpenAI credentials are needed only when a request uses those external capabilities; their absence does not block installation or host startup. |
| S-348.6 | Start `kb-create install` in a terminal against a clean platform root, leave the optional component selection empty, and supply an unavailable platform version so the operation stops during planning | The chooser names Workflow, project MCP, and Studio and explicitly offers the empty selection. The blank answer is accepted: the command proceeds to the expected catalogued `KB_INSTALL_INCOMPATIBLE_COMPONENTS` version error rather than refusing the selection. No installation receipt is written. This verifies the selection control and answer handling; S-348.1–S-348.5 still require installed outcomes for each profile, including the complete CLI-only profile. |
| S-348.7 | On isolated roots, submit each of the eight selections as a serialized V2 request to the installed `kb-create` CLI. Resolve it with `plan --input`, apply that same request with `apply --input`, inspect the receipt, and restart the installed host. Also submit an omitted selection, an unknown component, and a release index without component-selection metadata. | Every explicit selection, including `[]`, survives request serialization, plan, apply, receipt, and restart with the same selected capabilities and dependency graph as the interactive path. An omitted selection normalizes to no optional components. Unknown components and an index without release-owned selection metadata fail during planning, before a receipt or running host exists, with an actionable diagnostic. |
| S-348.8 | On an isolated root, attempt install and rollback for a verified release whose Marketplace defaults include SQLite, with a staged `better-sqlite3` package that cannot load on the current Node.js/OS/libc runtime; inspect the diagnostic, receipt, and active-version pointer | Before install receipt creation or rollback activation, kb-create loads the exact staged SQLite package through its declared adapter and executes a real in-memory SQLite write/read. If it cannot load or operate, the command fails with `KB_MARKETPLACE_INSTALL_FAILED`, identifies the adapter and exact `better-sqlite3` version, and recommends a compatible runtime or adapter. Install leaves no active receipt; rollback leaves the outgoing version active. A runtime is accepted when the native module works, regardless of OS/libc label; musl is not rejected by policy alone. |

## Pass criteria

Local access is the install default and requires no human authentication. CLI is
part of every supported profile. Workflow, project MCP, and Studio are
independent optional selections; the installer resolves their required
dependencies and reports the resulting selection. A clean CLI-only profile is
a complete supported install.
