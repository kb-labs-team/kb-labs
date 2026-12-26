# ADR-0069: Solo-First Documentation Architecture, Zero-Drift Reference, EN/RU Transcreation & SEO

- **Status:** Accepted
- **Date:** 2026-12-25
- **Scope:** `sites/web/apps/docs/`, `docs/qa/release-journey-coverage.md`, `scripts/generate-qa-case-coverage-docs.mjs`
- **Related:** [ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0064](0064-distributed-execution-plane-and-project-nodes.md), [ADR-0065](0065-execution-scoped-plugin-settings-and-user-preferences.md), [ADR-0066](0066-staged-adapter-config-and-async-host-restart.md), [ADR-0067](0067-platform-owned-mcp-registry-and-external-connect.md), [ADR-0068](0068-governed-outbound-mcp-capabilities-and-proposals.md)

## Context

The legacy documentation tree in `sites/web/apps/docs/content/en/` grew to over a hundred hand-written pages mixing shipped Solo features, planned Team/Cloud promises, and internal release checklists. It had no Russian content, broken Cyrillic heading anchors, dead `owners` paths in `sitemap.config.json`, links to retired `/product-sdk` routes, and only four commands backed by code generation.

Recent changes on `master` and stacked PRs (#1097, #1098) established:

- Single **Apache License, Version 2.0** (`LICENSE`) plus `TRADEMARK.md` (replacing retired `LICENSE-MIT` and `LICENSE-KB-PUBLIC`).
- Read-only **Docs MCP** endpoint at `/mcp` (`search_docs`, `get_doc`, `lookup_error`).
- **81 `kb-create` error pages** at `/[locale]/errors` and `/[locale]/errors/[code]`.
- Interactive bare `kb-create` onboarding with 5 presets (`ai-control-plane`, `custom-plugins`, `git-release`, `team-gateway`, `minimal`), official VPS Marketplace Registry, Platform Apps (`APP_ID` + `kbl_app_*`), local RBAC + `kbl_pat_*`, execution-scoped plugin settings (`useConfig<T>()`), staged adapter config + async host restart, platform-owned MCP registry, governed `useMcp()`, Activity Center MCP proposals, and additive personal MCP connections.

## Decisions

### 1. Wave-Based Rollout (Solo → Team → Enterprise)

Documentation ships in maturity waves:

- **Wave 1 (Solo, active now):** 4 tabs (`use`, `build`, `architecture`, `reference`) covering local installation, `WOW-1`…`WOW-5`, plugin/adapter/workflow/Studio authoring (including ADR-0065–0068), Solo trust/licensing architecture, and generated reference pages.
- **Wave 2 (Team, planned):** expands operations and adds an `operate` tab once team deployment scenarios (`S-004`) stabilize.
- **Wave 3 (Enterprise, planned):** covers org/project RBAC, SSO/JIT, and distributed execution plane runbooks (`ADR-0064`).

Internal engineering docs stay in root `docs/`. `release-journey-coverage.mdx` moves to `docs/qa/release-journey-coverage.md`.

### 2. Single Resolved Document Catalog & Existing Surfaces

`sites/web/apps/docs/lib/resolved-docs.ts` serves as the single catalog driving navigation tabs, Home (`/[locale]`), search (including expanded fragments, UI Kit components, and `kb-create` error codes), Markdown export, `llms.txt`, and `sitemap.xml`.

Existing PR #1089 surfaces stay first-class:
- Read-only Docs MCP (`app/mcp/route.ts` + `lib/docs-mcp.ts`) keeps its 3 read-only tools.
- 81 `kb-create` error pages (`app/[locale]/errors/**`) inherit `activeTab="reference"`, breadcrumbs, canonical/hreflang SEO, dynamic OG, and JSON-LD.

### 3. Docker-Safe Zero-Drift Snapshots

Because `sites/web/apps/docs/Dockerfile` bundles only `@kb-labs/docs-site` and its workspace dependency closure, Next.js runtime/build code reads only files inside `sites/web/apps/docs/`. Monorepo scripts commit deterministic, timestamp-free snapshots under `generated/`:

| Snapshot | Source |
| --- | --- |
| `generated/doc-source-snippets.json` | Workflow command examples and root `package.json` `engines.node` |
| `generated/errors-catalog.json` | `core/platform/src/error-envelope/errors.catalog.json` |
| `generated/cli-reference.json` | `cli/commands/src/commands/system/**` (`defineSystemCommand` + `defineCommand`) and `services/workflow/contracts/src/service-commands.ts` |
| `generated/sdk-exports.json` | `sdk/sdk/src/index.ts`, `sdk/sdk/src/adapters/index.ts`, `sdk/platform-client/src/index.ts` |

UI Kit component pages continue to use `@kb-labs/sdk/studio/catalog`, mounted at `/reference/ui-kit/<category>/<component>`.

### 4. EN/RU Transcreation (No Literal Translation)

- `en` is canonical. Each page declares `translation: required | optional | shared`.
- Copy follows `.agents/skills/kb-labs-product-copy` and `.agents/skills/kb-labs-studio-visual/references/copy-and-localization.md`: native phrasing adapted for each language, zero AI slop, proper Russian 3-form pluralization, and English commands/flags/codes/token prefixes.
- `sourceHash` (12-char SHA-256 of normalized EN `title`, `description`, and body excluding `updatedAt`) flags outdated RU pages in `docs-audit.mjs` and shows an outdated-translation banner in the UI.
- `shared` generated reference pages render with localized chrome and English technical symbols with no untranslated banner.

### 5. AI-Ready Layer Without a Parallel DSL

- Inline `<AgentTask>` blocks live right inside scenario guides alongside verified commands.
- `/<locale>/<slug>.md` returns clean Markdown with expanded generated fragments.
- `/llms.txt` lists all canonical pages, `.md` links, `/en/errors`, and `/mcp`.
- Header `Copy as Markdown` copies resolved Markdown directly.

### 6. Long-Horizon SEO Contract

- Clean URLs with permanent redirects from legacy routes.
- Per-page `canonical` and `hreflang` alternates (`en`, `ru`, `x-default` → `/en/...`).
- Untranslated fallback pages emit `robots: { index: false, follow: true }` and canonicalize to `/en/...`, excluded from `sitemap.xml`.
- Full localized `sitemap.xml` (Home, all canonical tabs, 81 `/errors` pages, UI Kit component pages) with real `updatedAt` timestamps.
- Dynamic per-page OpenGraph images via `/api/og` (`@kb-labs/web-og`), Cyrillic font subsets, and escaped JSON-LD (`WebSite` + `SearchAction`, `TechArticle`, `BreadcrumbList`).
