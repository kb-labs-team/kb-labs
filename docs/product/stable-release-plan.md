# Release 1: path to stable

Release 1 covers **both** solo local mode (`gateway.access.mode: "local"`) and
secured team self-hosted deployments (`gateway.access.mode: "secured"`), as
updated in the
[2026-12-28 product decision](decisions.md#release-1-includes-local-solo-and-secured-team-self-hosted-deployments)
(superseding the local-only narrowing in the
[2026-12-11 decision](decisions.md#release-1-a-selectable-local-platform-for-one-developer)).
The case catalog is the source of product requirements; this plan orders the
remaining work and does not replace the cases or their run evidence.

## Release rule

- Every `release: true` case for both local and secured/team Release 1 modes
  must be implemented and active, with all applicable steps passing an
  installed journey on both macOS and Linux (plus the secured team
  self-hosted profile). Do not treat secured/team runs as supplemental.
- Workflow, MCP, and Studio are optional selections. Verify CLI-only and the
  eight component combinations required by S-348, including the user-visible
  operation of each selected component. Do not silently skip an unavailable
  profile. Keep the candidate identity and run artifacts with the results.
- The coverage command gates planned release cases: passing step results do not
  make a case release-ready until its status is `active`. It still does not
  establish installed-candidate evidence across both operating systems or the
  selected-component matrix by itself; review those installed profiles and
  evidence explicitly before stable promotion.
- Cross-platform Journey evidence must identify the same full source commit
  and SHA-256 of the sealed release index on macOS and Linux. Require a local
  PASS for every applicable release claim on each OS; missing OS evidence,
  missing candidate identity, or a candidate mismatch fails closed. S-348.4's
  PASS is valid only when all eight component selections pass on that OS.

- The sealed platform candidate contains the platform core, services, binaries,
  and shared runtime packages required by those platform packages. It does not
  contain Marketplace adapter or plugin package roots, or extension-only
  packages, preserving the
  [2026-12-13 separate-artifact boundary](decisions.md#marketplace-defaults-are-separate-release-artifacts).
  Standard adapter defaults — `@kb-labs/adapters-fs`, `@kb-labs/adapters-sqlite`
  (including `kv` and `vector-store`), `@kb-labs/adapters-analytics-sqlite`,
  `@kb-labs/adapters-state-broker`, `@kb-labs/adapters-eventbus-cache`,
  `@kb-labs/adapters-pino`, `@kb-labs/adapters-log-ringbuffer`,
  `@kb-labs/adapters-log-document`, `@kb-labs/adapters-service-transport-http`,
  and `@kb-labs/adapters-openai` (including embeddings) — and selectable
  official plugins are separate Marketplace artifacts resolved at install time
  with recorded source, resolved version, and integrity provenance. Exact
  versions and the sealed index identity must come from the same candidate used
  for the installed journeys.
- **Distribution split (2026-12-20 decision):**
  - Platform packages and adapters default to `https://registry.npmjs.org`
    (internal canary, RC, and mirror runs override explicitly, e.g.
    `https://npm.kblabs.ru`).
  - The official Release 1 plugin pool is exactly five plugins —
    `@kb-labs/agents`, `@kb-labs/mind`, `@kb-labs/ops`, `@kb-labs/commit`,
    and `@kb-labs/release` (`@kb-labs/quality`, `@kb-labs/review`, and `@kb-labs/steward` are
    removed). Plugins distribute through the **KB Labs Marketplace Registry**
    (`kind: "registry"` with Ed25519 signing/provenance and Studio catalog),
    **not** raw npm, and are never bundled into the sealed platform binary.
  - **Open Release 1 gap:** no live public Registry URL or production Ed25519
    signing public key is provisioned in `platform-release.jsonc` yet, and
    `MarketplaceService` does not yet enforce per-kind routing (Registry-only
    for plugins, npm for platform/adapters). Until those land,
    `platform-release.jsonc` keeps `marketplace.sources` as
    `[{ "kind": "npm", "url": "https://registry.npmjs.org" }]` rather than
    inventing placeholder Registry URLs or keys. See
    [decisions.md](decisions.md#platform-and-adapters-use-npmjsorg-plugins-use-the-kb-labs-marketplace-registry).
- The clean CLI-only profile must install and start without adapter bindings,
  adapter options, or `OPENAI_API_KEY`. Doctor reports missing OpenAI
  credentials as warnings; first-use credentials for an external OpenAI
  request are a separate requirement. The deterministic LLM fixture in S-350
  proves the Commit preview flow and does not stand in for external OpenAI
  credentials.
- Run the repository release checks and clean-machine installation against the
  same candidate. A stable tag and publication are release operations and need
  explicit owner authorization after the candidate has passed verification.

## WOW-1…WOW-5 scope

Release 1 expands the release gate to five end-to-end developer journeys
backed by seven active promoted cases (`S-016`, `S-123`, `S-336`, `S-369`,
`S-374`, `S-199`, `S-322`; `S-015` is historical after the `@kb-labs/review`
retirement in [decisions.md](decisions.md#retirement-of-kb-labsreview-d-07))
alongside the existing release cases. Each promoted case must be marked
`release: true`, reach `status: active`, and pass on the installed candidate on
both macOS and Linux.

| Journey | Cases | Scope and key invariants |
|---|---|---|
| **WOW-1** — 2 minutes to live Studio on a foreign repo | [S-348](../qa/scenarios/S-348-local-install-and-component-selection.md), [S-349](../qa/scenarios/S-349-local-install-diagnostics.md), [S-336](../qa/scenarios/S-336-studio-create-project-from-empty-state.md), [S-196](../qa/scenarios/S-196-multiple-projects-current-context.md) | Default local profile without `OPENAI_API_KEY` or manual setup; Studio connects an existing TS/JS Git repo without modifying it (no `.kb/` created); second project switching. |
| **WOW-2** — 1 plugin → auto-MCP for built-in agent and external clients | [S-045](../qa/scenarios/S-045-project-mcp-tools.md), [S-350](../qa/scenarios/S-350-local-commit-plugin-first-use.md), [S-199](../qa/scenarios/S-199-mind-mcp-and-plugins-across-projects.md), [S-374](../qa/scenarios/S-374-agent-project-settings.md) (`S-374.4`, `S-374.8`, `S-374.9`) | Install official plugins (`@kb-labs/agents`, `@kb-labs/mind`, `@kb-labs/ops`, `@kb-labs/commit`, `@kb-labs/release`) via Marketplace; external Streamable HTTP client lists and calls tools from all 5 plugins plus `workflow__workflow_run` and `kb-labs__mcp_diagnostics`; Studio provides *Connect built-in KB Labs MCP* (explicit confirmation per `S-374.4`, never silent auto-start) and *Copy MCP config*; built-in agent uses project MCP in a **project-checkout chat** (not in an isolated worktree); catalog isolation across two projects. |
| **WOW-3** — Local Mind RAG + Ops Diagnostics without Docker or Qdrant | [S-016](../qa/scenarios/S-016-mind-rag-search.md), [S-199](../qa/scenarios/S-199-mind-mcp-and-plugins-across-projects.md) | SQLite vector store index update/status/search/ask; `@kb-labs/ops` replaces the retired `@kb-labs/review` plugin (see `decisions.md`, `S-015` historical); MCP invocation; strict index and result isolation between Project A and Project B. |
| **WOW-4** — Controlled agent + MCP manager in Studio | [S-364](../qa/scenarios/S-364-studio-agent-chats.md), [S-369](../qa/scenarios/S-369-agent-tool-policy.md), [S-374](../qa/scenarios/S-374-agent-project-settings.md) | Isolated **worktree chat** for edits (streaming, `Correct`/`Queue`, `Ask` approval and saved routine project command; project MCP intentionally omitted per `plugins/agents/src/rest/handlers/run-handler.ts:279-281`), primary branch clean with diff visible; Agent settings for Skills (`$`), MCP servers (>32 tools with token estimate, allowlist, bounded search/call, explicit confirm for agent proposals), and `AGENTS.md` instructions. |
| **WOW-5** — Commit + Release Manager + Workflow with Human Approval | [S-123](../qa/scenarios/S-123-studio-commit-plugin-page.md), [S-322](../qa/scenarios/S-322-plugin-workflow-templates.md), [S-351](../qa/scenarios/S-351-local-workflow-inputs.md), [S-354](../qa/scenarios/S-354-activity-center.md), [S-355](../qa/scenarios/S-355-activity-interactions.md), [S-361](../qa/scenarios/S-361-workflow-activity.md), [S-270](../qa/scenarios/S-270-platform-plugin-workflow-logs.md), [S-347](../qa/scenarios/S-347-basic-local-analytics.md) | Commit plan UI in `/p/commit`; plugin workflow template discovery in `/p/release` (`dry-run`, `hotfix`, `full-release`); `dry-run` on a plain TS/JS package without `scope: platform`, `pnpm kb`, or `kb-devkit`; `builtin:approval` pause and single decision across surfaces in Activity Center; redacted logs by execution/correlation ID; basic analytics. |

## Foreign-Repo Smoke Gate

Before Release 1 promotion, run one mandatory end-to-end smoke gate on both
**macOS and Linux** against the **same full source commit and SHA-256 of the
sealed release index**. Missing OS evidence, missing candidate identity, or any
commit/SHA-256 mismatch fails closed.

- **Fixture requirements:** a plain TS/JS Git repository with `package.json`,
  no `devkit.yaml`, no `.kb/`, no `pnpm kb` scripts, and no `OPENAI_API_KEY`.
- **Required flow:**
  1. **WOW-1:** clean install → open Studio in local mode → connect the
     foreign repo without creating `.kb/` → switch across two projects.
  2. **Plugin install:** install `@kb-labs/agents`, `@kb-labs/mind`,
     `@kb-labs/ops`, `@kb-labs/commit`, and `@kb-labs/release` via
     Marketplace (`MarketplaceInstallSpecs`).
  3. **WOW-2:** external MCP `tools/list` and `tools/call` across all 5 plugins;
     explicit-confirm *Connect built-in KB Labs MCP* and *Copy MCP config*;
     project-checkout agent calls a project MCP tool; two-project isolation.
  4. **WOW-3:** `mind` SQLite RAG + `review` heuristic/missing-key error +
     two-project isolation.
  5. **WOW-4:** isolated worktree chat (`Ask` approval, clean base branch,
     diff visible, no project MCP) + Agent settings (Skills, MCP >32 tools,
     `AGENTS.md`).
  6. **WOW-5:** `/p/commit` plan UI + `/p/release` template discovery and
     foreign-repo `dry-run` + Activity Center approval + redacted logs and
     basic analytics.

## Work in priority order

| Priority | Work and cases | Completion evidence | Dependencies |
|---|---|---|---|
| 1 | Define and implement component selection, dependency resolution, CLI-only startup, and local access: [S-348](../qa/scenarios/S-348-local-install-and-component-selection.md). | The installed journey checks all declared combinations, no human login, component absence, and the selected component operations. | A release candidate, isolated install roots, project and Commit fixtures; Studio and MCP portions depend on their working flows below. |
| 2 | Establish an actionable first-install failure and recovery path: [S-349](../qa/scenarios/S-349-local-install-diagnostics.md). | An installed journey observes healthy doctor output, the named missing-receipt error, and recovery without project data changes. | S-348 local baseline. |
| 3 | Install, exercise, and remove a representative plugin: [S-350](../qa/scenarios/S-350-local-commit-plugin-first-use.md). | Installed journey proves project-scoped install, discovery, deterministic Commit preview and removal. | Local install, registered Git project, deterministic LLM fixture. The fixture also supports MCP and adapter-author journeys. |
| 4 | Complete project selection and isolation: [S-196](../qa/scenarios/S-196-multiple-projects-current-context.md), with existing S-043. | CLI resolves both project roots and nested directories correctly; Studio switches the selected project when installed. | Local install and two projects; Studio step needs selected Studio. |
| 5 | Run a workflow with input and inspect its output: [S-351](../qa/scenarios/S-351-local-workflow-inputs.md), with existing S-002 and S-009. | Installed journey proves the input, terminal result, and logs in the Workflow-selected profile. | Registered project and selected Workflow. |
| 6 | Install and use an adapter, then author and exercise one locally: [S-292](../qa/scenarios/S-292-vibeproxy-marketplace-adapter.md), [S-346](../qa/scenarios/S-346-adapter-author-local-loop.md). | Installed journey proves Marketplace install and scaffold → build → bind → real Commit call; the unmodified generated adapter builds. | Plugin fixture from S-350, platform adapter binding, and scaffold dependencies. |
| 7 | Prove local investigation and basic usage visibility: [S-270](../qa/scenarios/S-270-platform-plugin-workflow-logs.md), [S-347](../qa/scenarios/S-347-basic-local-analytics.md). | Installed journeys find the failure by correlation/execution ID, verify redaction, and show basic analytics; Studio checks run in Studio-selected profiles. | Plugin/workflow fixtures and selected Studio where applicable. |
| 8 | Verify and stabilize the exact candidate. | Case coverage and candidate evidence are complete for required OS and profiles; clean-install, failure recovery, uninstall safety, and the release checks pass. Triage failures and rerun affected checks against the final candidate. | All previous rows, built release artifacts, and the required test environments. |

Work can proceed concurrently when dependencies permit. A case remains
`planned` until its user-observable steps are implemented and verified; source
claims and unit tests alone are not a successful installed journey. Existing
scenarios outside the gate remain available for future releases.

## Work started

- S-348 has interactive component selection and an installed journey matrix
  for all eight combinations. Candidate runs and evidence of selected
  component operations remain outstanding on both required operating systems.
- S-348.5 already claims a clean CLI-only install with no adapter options and
  no OpenAI key. Its current journey assertion checks storage, embeddings, and
  vector storage plus doctor warnings; it must cover the full default-provider
  list in the case before S-348 can become active. No candidate publication or
  successful run on both operating systems is established by this source
  change.
- S-349 has journey assertions for the missing-receipt diagnostic, secret
  redaction, and project-file preservation, in addition to the healthy and
  restored-state checks. These still need installed candidate evidence.
- S-350 has an isolated project journey for installing, exercising, and
  removing Commit with a deterministic LLM fixture. It still needs an installed
  candidate run.
- S-351 reuses the installed workflow journey's existing input, terminal-state,
  and log assertions; its three steps are now claimed by that journey. The
  selected-profile run still needs to pass on the release candidate.
- S-346's generated LLM implementation has been aligned with the `ILLM`
  response and streaming contract. A regression test type-checks the rendered
  source against the platform interfaces; the generated package and full
  author loop still need a clean build and installed journey verification.
- After the scope change, the stale S-054.9 release-claim baseline was removed;
  `qa cases validate` reports no catalog or claim diagnostics. This validates
  declarations and claims, not installed run results or planned obligations.
- A separate Journey repair worktree reports a local canary install, project
  registration, workflow, and local plugin/adapter add and remove. Its local
  adapter-link and packaged-scaffold fixes have been integrated into this
  checkout, with focused tests; the rest of that worktree remains unintegrated.
  Its canary adapter install failed while resolving dependencies through npmjs,
  and its workflow health and metrics calls returned errors. Reproduce these
  against the release candidate and the configured package source.
