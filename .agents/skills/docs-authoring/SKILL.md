---
name: docs-authoring
description: Write and edit KB Labs technical documentation (MDX pages, compiled TypeScript snippets, published package READMEs, internal guides, and ADRs) using the JTBD × Diátaxis × Case-First system. Use whenever changing user-visible behavior, Markdown/MDX docs, or package READMEs.
---

# Documentation authoring (JTBD × Diátaxis × Case-First)

Product cases in `docs/qa/scenarios/*.md` (`S-###` and `PC-###`) are the product truth ([ADR-0050](../../../docs/adr/0050-product-cases-are-the-specification.md)). Leave every documentation page actionable to a reader or AI agent trying to accomplish a concrete job — never merely announcing that a feature exists. Keep detail proportional to the change.

## 1. Choose the right Diátaxis mode & onboarding modality

Read [sites/web/apps/docs/CONVENTIONS.md](../../../sites/web/apps/docs/CONVENTIONS.md) before structuring or rewriting a page:

- **Tutorial (`use/quick-start`, `build/first-*`):** One linear, deterministic happy path to first value. Zero branch matrices before the reader gets a working result.
- **How-To Guide (`use/*`, `deploy/*`):** Outcome-oriented steps for one concrete job (*"Connect Claude Code via 1-click MCP"*, *"Deploy Team Server with TLS & RBAC"*), ending with an exact verification check.
- **Explanation (`architecture/*`):** Mental models, trust boundaries, trade-offs, and C4 diagrams — don't bury install runbooks here.
- **Reference (`reference/*`, `errors/*`):** Exhaustive, source-generated schemas, flags, exports, and error codes (`<CliReference />`, `<SdkExports />`, `<ErrorCatalog />`).

Respect the two product onboarding modalities and maturity tiers:
- **Solo & Build (`use/*`, `build/*`):** **Agentic-First + Inspectable Compiled Code** (~3–5 min honest install, zero API keys for initial MCP `S-413`, local CLI runners `S-492` [`codex`, `claude`, `agy` in `local` mode only], `kb scaffold`, and YAML workflows; pair `<AgentTask />` with real code/commands).
- **Team & Enterprise (`deploy/*`):** **Manual-First** deterministic operator setup first, then hand teammates `/[locale]/use/join-team-server`. Single-server Team `secured` is `maturity: "stable"` (no badge); Enterprise scale-out pages (SSO/Audit, Node Fleet, external Storage, Quotas) carry `maturity: "beta"`.

## 2. Page anatomy & 7 snippet craft rules

- **Context Passport (`<ContextPassport />`):** Start task/guide pages (`use/*`, `deploy/*`, `build/*` except tab indexes) with `<ContextPassport appliesTo="..." role="..." apiKey="..." prerequisites="..." />` so readers immediately know deployment mode, required RBAC role, whether an LLM/embeddings API key is needed, and prerequisites.
- **Page budget (`< 10,000` chars):** Keep the main path scannable; fold edge-case troubleshooting and deep optional matrices into `<Details summary="...">`.
- **Zero prose-without-code:** If a section teaches a command, SDK hook, manifest field, HTTP endpoint, or config key, show a concrete copyable example. Prose like *"pass the inputs to the client"* or *"configure `manifest.settings`"* without showing the actual shape is a `P1` defect.
- **Compile-verified TypeScript (`<CodeSnippet />`):** Place non-trivial TypeScript plugin/adapter examples in `sites/web/apps/docs/snippets/<area>/<file>.ts` and embed them via `<CodeSnippet src="<area>/<file>.ts" title="..." />` in both EN and RU MDX. They must compile against `@kb-labs/sdk` via `pnpm --filter @kb-labs/docs-site typecheck`.
- **Reuse source-backed CLI examples:** Prefer `<CommandExamples command="..." match="..." />` when a CLI manifest already carries the canonical example.
- **Strict SDK & tool boundaries:** User guides import only from `@kb-labs/sdk` (never `@kb-labs/core-*` or Studio internals), never tell end users to run internal monorepo `kb-devkit`, and never use retired V1 commands (`kb-create swap`, `kb marketplace plugins refresh`, `kb mind rag-query`, `kb plugin:validate`, `definePluginManifest`).
- **Expected output:** Show the exact verification command or relevant output fields so the reader knows the step succeeded.

## 3. Published package `README.md` contract (`plugins/*`, `adapters/*`)

Every non-private `plugins/<name>/README.md` and `adapters/<name>/README.md` ships to npm and Studio Marketplace. Keep it aligned with `S-###` `doc_targets` using these 6 concise sections:

1. **What it solves** (1–2 sentences + applicability across `local` / `secured`).
2. **Install & trust** (`kb marketplace install @kb-labs/<name>` or `kb.config.json` adapter registration; note if included in the Core 4 default bundle).
3. **Configuration** (`manifest.settings` or adapter options JSON/TypeScript shape + required env vars / API keys, or explicit *"No API keys required"*).
4. **Commands / tools / Studio pages** (real `kb <group> <cmd>` examples or SDK hook usage).
5. **Permissions & security** (required manifest permissions, RBAC roles, outbound network/MCP scope).
6. **Troubleshooting** (common typed error codes + fix commands).

## 4. Localization (EN + RU) & verification

- Follow [kb-labs-product-copy](../kb-labs-product-copy/SKILL.md): transcreate into natural engineering Russian (zero AI slop, zero em-dashes in headings/titles/descriptions, proper 3-form Russian plurals). Keep CLI commands, flags, error codes, `caseRefs`, and generated/compiled MDX directives identical between EN and RU.
- Update `updatedAt` when substance changes, update RU transcreation, and stamp `sourceHash` with `pnpm --filter @kb-labs/docs-site docs:ack-ru <tab/slug>`.
- Remove obsolete instructions in the same section rather than leaving contradictory alternatives.
- Run verification before finishing (see [docs-source-sync](../docs-source-sync/SKILL.md)):
  ```bash
  pnpm --filter @kb-labs/docs-site docs:source-check
  pnpm --filter @kb-labs/docs-site docs:case-check
  node sites/web/apps/docs/scripts/docs-audit.mjs
  pnpm --filter @kb-labs/docs-site typecheck
  pnpm --filter @kb-labs/docs-site test
  ```
  Run `pnpm --filter @kb-labs/docs-site build` whenever MDX components, sitemap routes, or snippet rendering changed.
