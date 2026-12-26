# KB Labs Docs Conventions (Wave 1: Solo)

Single source of truth for URL structure, file naming, frontmatter, localization, zero-drift snapshots, SEO, and CI validation (see [ADR-0069](../../../../docs/adr/0069-documentation-architecture-solo-first.md)).

---

## Rollout Waves

1. **Wave 1 (Solo, active):** local installation with `kb-create` presets, `WOW-1` through `WOW-5`, plugin settings (`ADR-0065`), staged adapter config and async restart (`ADR-0066`), platform-owned MCP registry (`ADR-0067`), governed `useMcp()` and Activity Center proposals (`ADR-0068`), Solo trust/Apache-2.0 architecture, and generated references.
2. **Wave 2 (Team, planned):** adds the `operate` tab once `S-004` and team deployment scenarios stabilize.
3. **Wave 3 (Enterprise, planned):** adds org/project RBAC, SSO/JIT, and distributed execution plane runbooks (`ADR-0064`).

Internal engineering docs (ADRs, QA scenario catalogs, release journey coverage) stay in root `docs/`.

---

## Tabs & URL Structure

```
/[locale]                    ← role-oriented Home landing page (en | ru)
/[locale]/[tab]              ← tab index (content/<locale>/<tab>/index.mdx)
/[locale]/[tab]/[page]       ← canonical page (kebab-case, max 2 levels below locale)
/[locale]/[tab]/[page].md    ← raw Markdown with generated fragments expanded
/[locale]/errors             ← 81 kb-create error codes index
/[locale]/errors/[code]      ← individual kb-create error page
/mcp                         ← read-only Streamable HTTP Docs MCP server
/llms.txt                    ← machine-readable index of all canonical pages
```

| Tab | Label (EN / RU) | Purpose |
| --- | --- | --- |
| `use` | Use / Использование | Setup, presets, projects, `WOW-1`…`WOW-5`, settings, MCP, diagnostics |
| `build` | Build / Разработка | Workflows, `kb.plugin/3` plugins, `useConfig`, `useMcp`, adapters, Studio UI Kit |
| `architecture` | Architecture / Архитектура | Default SQLite stack, Gateway, trust boundaries, Apache-2.0, wave roadmap |
| `reference` | Reference / Справочник | Generated Error Catalog, CLI Reference, SDK Exports, UI Kit, `kb-create` errors |

Virtual UI Kit component pages live at `/[locale]/reference/ui-kit/<category>/<component>`.

---

## Frontmatter Schema

```yaml
---
title: string          # required — h1, sidebar, <title>, and OG image
description: string    # required — meta description, cards, llms.txt, search summary
updatedAt: YYYY-MM-DD  # required — sitemap lastModified, TechArticle dateModified
order: number          # optional — sidebar sort order within tab
hidden: boolean        # optional — hide from sidebar and sitemap
translation: required | optional | shared  # optional — defaults to sitemap policy
sourceHash: string     # RU only — 12-char SHA-256 of normalized EN title+description+body
caseRefs: string[]     # optional — QA scenario IDs from docs/qa/scenarios/
keywords: string[]     # optional — SEO keywords
---
```

---

## Copy & Localization Policy (EN / RU)

Follow `.agents/skills/kb-labs-product-copy` and `.agents/skills/kb-labs-studio-visual/references/copy-and-localization.md`:

- **Transcreate, do not translate word-for-word.** Adapt phrasing, rhythm, headings, and SEO metadata naturally for each language. Keep technical facts, CLI commands, flags, error codes, `caseRefs`, token prefixes (`kbl_app_`, `kbl_pat_`), and generated source directives identical across EN and RU.
- Avoid AI slop words, exclamation marks, closing morals, and em-dash clutter (zero em-dashes in titles, descriptions, headings, and buttons; at most 1 per body section).
- Use proper Slavic 3-form pluralization in Russian (`1 пакет / 2 пакета / 5 пакетов`).
- `translation: "required"` requires both `content/en/` and `content/ru/` (`docs-audit.mjs` fails if missing).
- `translation: "shared"` lives in `content/en/` only (UI chrome localized, technical identifiers English, no untranslated banner).
- `sourceHash` flags outdated RU pages as warnings in `docs-audit.mjs` and shows an outdated-translation notice in the UI.
- Glossary: `i18n/glossary.json`.

---

## Source-Backed Fragments & Docker Boundary

Next.js runtime/build code reads only files inside `sites/web/apps/docs/`. Monorepo extraction commits deterministic, timestamp-free snapshots under `generated/`:

- `<CommandExamples command="..." match="..." />` → `generated/doc-source-snippets.json`
- `<NodePolicy />` → `generated/doc-source-snippets.json`
- `<ErrorCatalog area="..." />` → `generated/errors-catalog.json`
- `<CliReference group="..." />` → `generated/cli-reference.json`
- `<SdkExports package="..." />` → `generated/sdk-exports.json`

Refresh: `pnpm --filter @kb-labs/docs-site docs:source-sync`
Verify: `pnpm --filter @kb-labs/docs-site docs:source-check`

---

## Validation

```bash
node sites/web/apps/docs/scripts/docs-source-check.mjs
node sites/web/apps/docs/scripts/docs-audit.mjs
node --test sites/web/apps/docs/scripts/*.test.mjs
pnpm --filter @kb-labs/docs-site typecheck
pnpm --filter @kb-labs/docs-site build
```
