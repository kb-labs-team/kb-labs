# KB Labs Docs Conventions (JTBD × Diátaxis × Case-First)

Single source of truth for information architecture, onboarding modalities, maturity badges, frontmatter, compiled snippets, Case-First cross-sync, localization, and CI gates (building on [ADR-0050](../../../../docs/adr/0050-product-cases-are-the-specification.md) and [ADR-0069](../../../../docs/adr/0069-documentation-architecture-solo-first.md)).

---

## 1. Product Positioning, Modalities & Official Plugin Tiers

Documentation serves two distinct adoption modalities and must never blur them:

1. **Solo & Build (`use/*`, `build/*`) — Agentic-First + Inspectable Compiled Code:**
   - Honest ~3–5 minute cold setup (`kb-create install --preset ai-control-plane`), zero API keys required for the initial value loop: 1-click workspace MCP (`S-413`), local Studio CLI runners (`S-492`: `codex`, `claude`, `agy` using existing developer logins in `local` mode only; `Cursor` and `Gemini CLI` connect as external MCP clients), `kb scaffold`, and YAML workflows.
   - Pair every agentic shortcut (`<AgentTask />`) with real, inspectable, `tsc --noEmit`-compiled TypeScript or CLI examples (`<CodeSnippet />` / `<CommandExamples />`) so senior engineers see the exact V3 contracts and Docs MCP (`/mcp`) returns zero-hallucination code.
2. **Team & Enterprise (`deploy/*`) — Manual-First Operator Control:**
   - Deterministic self-hosted installation (`kb-deploy`, Docker Compose, TLS, secrets, RBAC, storage, Node Fleet) first; once the operator finishes setup, hand teammates `/[locale]/use/join-team-server` (`kbl_pat_*`, Studio URL, 1-click MCP) to enter the governed agentic loop in under two minutes.

### Official Plugin Lineup

- **Core 4 Default Bundle** (installed out of the box, documented in main `use/*` onboarding):
  1. `@kb-labs/agents` — Studio Agents workspace, governed tools, local CLI runners (`local` mode) & LLM runs.
  2. `@kb-labs/workflow-studio` — declarative YAML workflows, approvals, triggers, and run timelines.
  3. `@kb-labs/analytics` — local-first telemetry, usage, cost, and execution metrics (`requires: []`, zero API keys).
  4. `@kb-labs/mind` — semantic hybrid code search & RAG (requires an embeddings provider key such as `OPENAI_API_KEY` or configured embeddings adapter before indexing; never present `Mind` indexing in a zero-key step before embeddings setup).
- **Official 3 1-Click Marketplace Add-ons** (installed on demand via Studio Marketplace or `kb marketplace install`):
  1. `@kb-labs/quality` — repository architecture, health, and ratchet audits (zero API keys; canonical hero package for Marketplace install examples).
  2. `@kb-labs/release` — governed versioning, changelogs, and release trains.
  3. `@kb-labs/ops` — container, backup, and VPS operations.
- Do not promote `@kb-labs/commit` in primary onboarding or hero flows (modern coding agents author commits natively).

### Maturity Labeling (`stable` vs `beta`)

- **`maturity: "stable"`** (default, no badge rendered): Solo `local` mode, `build/*` SDK/plugin/workflow authoring, and single-server Team `secured` deployment (Gateway auth, built-in RBAC roles, `kbl_pat_*` PATs, `kbl_app_*` service principals).
- **`maturity: "beta"`** (renders a calm `Beta` pill in the page header with localized disclosure): Enterprise scale-out axes — SSO/OIDC & Audit (`deploy/sso-and-audit`), distributed `kb-host-agent` Node Fleet (`deploy/node-fleet`, `architecture/distributed-nodes`), external production storage (`deploy/storage-and-adapters`: MongoDB, Redis, Qdrant, S3), and Quotas & Budgets (`deploy/quotas`).
- Never label shipped capabilities `"Planned"`, `"Wave 2/3"`, or alarmist `"unstable / experimental"`.

---

## 2. Tabs & URL Structure (Clean Breaks, Zero Legacy Redirects)

```
/[locale]                    ← role-oriented Home landing page (en | ru)
/[locale]/[tab]              ← tab index (content/<locale>/<tab>/index.mdx)
/[locale]/[tab]/[page]       ← canonical page (kebab-case, max 2 levels below locale)
/[locale]/[tab]/[page].md    ← raw Markdown with all generated & compiled fragments expanded
/[locale]/errors             ← kb-create error codes index
/[locale]/errors/[code]      ← individual kb-create error page
/mcp                         ← read-only Streamable HTTP Docs MCP server (section-aware, 32k ceiling)
/llms.txt                    ← machine-readable index of all canonical pages
```

| Tab | Label (EN / RU) | Purpose |
| --- | --- | --- |
| `use` | Use / Использование | Solo Zero-Key Quickstart, Join a Team Server, projects, Core 4 guides, Official 3 Marketplace add-ons, settings, MCP, diagnostics |
| `deploy` | Deploy / Развёртывание | Self-hosted Team `secured` install (`Stable`), RBAC & tokens (`Stable`), and Enterprise scale-out guides (`Beta`: Storage, SSO & Audit, Node Fleet, Quotas) |
| `build` | Build / Разработка | Workflows, `kb.plugin/3` plugins, `useConfig`, `useMcp`, domain events, adapters, Studio UI Kit |
| `architecture` | Architecture / Архитектура | Runtime & Gateway, security/isolation & trust boundaries, distributed Node Fleet (`Beta`), licensing |
| `reference` | Reference / Справочник | Configuration (`kb.config.json`), Error Catalog, CLI Reference, SDK Exports, UI Kit, `kb-create` errors |

### Sitemap Page Metadata (`sitemap.config.json`)

- `navGroup: "start"` places entry pages (`use/quick-start`, `use/join-team-server`) in the top sidebar start group without hardcoded slug lists in React components.
- `maturity: "stable" | "beta"` controls the calm `Beta` badge in `<DocsLayout />`.
- **Clean route breaks (no legacy redirects or `legacySlugs`):** Do not maintain legacy redirect tables in `next.config.mjs` or `sitemap.config.json`. When renaming or moving a doc slug, update every caller (`tools/kb-create`, `studio`, `sites/web`, internal links, and `doc_targets`) directly in the same change (`docs-audit.mjs` and `check-links.mjs` enforce zero broken links).

---

## 3. JTBD × Diátaxis Page Design & Components

Every page serves one primary Diátaxis mode (`Tutorial`, `How-To Guide`, `Explanation`, or `Reference`):

- **Context Passport (`<ContextPassport />`):** Place immediately after frontmatter on every task/guide page (`use/*`, `deploy/*`, `build/*` except tab indexes) so readers and agents see constraints in 3 seconds:
  ```mdx
  <ContextPassport
    appliesTo="Solo · Team · Enterprise"
    role="developer"
    apiKey="Not required"
    prerequisites="Registered project (/use/projects)"
  />
  ```
- **Progressive Disclosure (`<Details summary="...">`):** Keep the primary happy path scannable (`< 10,000` characters per page). Fold secondary troubleshooting, edge-case platform overrides, or verbose payload schemas inside `<Details />`.
- **7 Snippet Craft Rules:**
  1. **Zero prose-without-code:** Any section teaching a CLI command, SDK hook, manifest field, HTTP route, or config key MUST show a concrete, copyable example.
  2. **Compile-verified TypeScript (`<CodeSnippet />`):** Non-trivial plugin/adapter TypeScript examples live in `sites/web/apps/docs/snippets/**/*.ts` and are embedded via `<CodeSnippet src="plugin-settings/generate-command.ts" title="src/cli/commands/generate.ts" />`. They compile against `@kb-labs/sdk` during `pnpm --filter @kb-labs/docs-site typecheck`.
  3. **Public SDK boundary only:** User guides import exclusively from `@kb-labs/sdk` (and `@kb-labs/sdk/*` subpaths) — never `@kb-labs/core-*`, `@kb-labs/shared-*`, or Studio internals (`docs-audit.mjs` blocks violations).
  4. **No internal monorepo tools in user docs:** Never tell end users to run `kb-devkit` (internal monorepo tool, not shipped by `kb-create`). Use `kb`, `kb-create`, `kb-dev`, `kb-deploy`, `kb-monitor`, and standard package-manager scripts (`pnpm build`).
  5. **No retired V1 commands or APIs:** `docs-audit.mjs` blocks retired commands/identifiers (`kb-create swap`, `kb-create install-service`, `kb marketplace plugins refresh`, `kb mind rag-query`, `kb plugin:validate`, `definePluginManifest`).
  6. **Honest runtime & credential boundaries:** State explicitly when an embeddings/LLM API key is required (e.g. `Mind` indexing) and when a feature is `local`-mode only (e.g. Studio local CLI runners `S-492` return `403` in `secured` mode).
  7. **Verification output:** End procedural steps with the exact command or observable output that proves success.

---

## 4. Frontmatter Schema & Localization (EN / RU)

```yaml
---
title: string          # required — h1, sidebar, <title>, and OG image
description: string    # required — meta description, cards, llms.txt, search summary
updatedAt: YYYY-MM-DD  # required — sitemap lastModified, TechArticle dateModified
order: number          # optional — sidebar sort order within tab
hidden: boolean        # optional — hide from sidebar and sitemap
translation: required | optional | shared  # optional — defaults to sitemap policy
sourceHash: string     # RU only — 12-char SHA-256 of normalized EN title+description+body
caseRefs: string[]     # QA scenario IDs (synced automatically via docs:case-sync)
keywords: string[]     # optional — SEO keywords
---
```

- Follow `.agents/skills/kb-labs-product-copy`: **transcreate, do not translate word-for-word.** Zero AI slop, zero em-dashes in titles/descriptions/headings/buttons (max 1 per body section), proper Russian 3-form plurals (`1 пакет / 2 пакета / 5 пакетов`).
- Keep generated/compiled directives (`<CodeSnippet />`, `<CommandExamples />`, `<NodePolicy />`, `<ErrorCatalog />`, `<CliReference />`, `<SdkExports />`) identical in order and props between `content/en/<slug>.mdx` and `content/ru/<slug>.mdx`.
- **Draft-aware `sourceHash` gate:** Locally and on Draft PRs, outdated `sourceHash` emits a warning so EN authoring can iterate fast. On Ready-for-Review PRs, `merge_group`, or when `KB_DOCS_STRICT_I18N=1` is set, outdated `sourceHash` is a **blocking error**. After updating RU transcreation (or for typo-only EN edits that need no RU prose change), stamp the hash with:
  ```bash
  pnpm --filter @kb-labs/docs-site docs:ack-ru <tab/slug>
  ```

---

## 5. Case-First Truth Ledger & Source-Backed Snapshots

Product cases in `docs/qa/scenarios/*.md` (`S-###` and `PC-###`) are the sole root of product truth (ADR-0050):

1. **Scenario → Doc binding (`doc_targets` & `planned_steps`):**
   - User-facing scenarios declare `doc_targets: [use/quick-start, plugins/agents/README.md]` (internal scenarios declare `doc_targets: []`).
   - During Stage-1 TDD edits to an already-`active` release scenario, list new unimplemented step IDs in `planned_steps: [S-###.n]` until implementation lands; `planned_steps` are excluded from live doc digests and the release claim baseline.
2. **Collision- & Hijack-Safe Ledger (`generated/doc-case-ledger.json`):**
   - Line-sorted per-pair entries `"<docTarget>::<S-###>": "<topic-slug>@<steps-sha256>"` eliminate Merge-Queue combined-hash conflicts while pinning the scenario's semantic `topic-slug`.
   - If parallel branches collide on `S-###` and one scenario is renumbered on rebase (`S-495-quotas.md` → `S-496-quotas.md`), `docs:case-check` blocks wrong-case hijacking and `docs:case-sync` auto-migrates `caseRefs` to `S-496` instead of attaching to the other branch's `S-495`.
   - Referencing `status: historical` or `status: draft` scenarios in live docs is a blocking error.
3. **Source-Backed Snapshots (`generated/*.json`):**
   - `<CodeSnippet src="..." title="..." />` → `snippets/<src>` (verified by `tsc --noEmit` + `docs-source-check.mjs`)
   - `<CommandExamples command="..." match="..." />` & `<NodePolicy />` → `generated/doc-source-snippets.json`
   - `<ErrorCatalog area="..." />` → `generated/errors-catalog.json`
   - `<CliReference group="..." />` → `generated/cli-reference.json`
   - `<SdkExports package="..." />` → `generated/sdk-exports.json`

---

## 6. Validation Commands

```bash
pnpm --filter @kb-labs/docs-site docs:source-sync
pnpm --filter @kb-labs/docs-site docs:case-sync
pnpm --filter @kb-labs/docs-site docs:source-check
pnpm --filter @kb-labs/docs-site docs:case-check
node sites/web/apps/docs/scripts/docs-audit.mjs
pnpm --filter @kb-labs/docs-site docs:staleness -- --git-diff --summary
pnpm --filter @kb-labs/docs-site typecheck
pnpm --filter @kb-labs/docs-site test
pnpm --filter @kb-labs/docs-site build
```
