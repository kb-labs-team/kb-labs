---
name: docs-source-sync
description: Keep KB Labs documentation mechanically synchronized with product cases (S-### doc_targets & doc-case-ledger.json), compiled TypeScript snippets, generated source snapshots, and noise-free ownership zones. Use when changing product cases, CLI/SDK/error contracts, docs pages, sitemap.config.json, or staleness checks.
---

# Documentation source & case sync

Use this workflow whenever changing product scenarios (`docs/qa/scenarios/*.md`), public CLI/SDK/error contracts, `sites/web/apps/docs/` content, compiled `snippets/*.ts`, or `sitemap.config.json`. For writing prose and examples, pair with [docs-authoring](../docs-authoring/SKILL.md).

## 1. Three-tier truth & sync hierarchy

1. **Product Case Truth (`docs/qa/scenarios/*.md` → `generated/doc-case-ledger.json`):**
   - Scenarios are the authoritative specification ([ADR-0050](../../../docs/adr/0050-product-cases-are-the-specification.md)). User-facing scenarios declare `doc_targets: [<doc-slug>, plugins/<pkg>/README.md]` (internal scenarios declare `doc_targets: []`).
   - During Stage-1 TDD on an already-`active` release case, declare new unimplemented steps in `planned_steps: [S-###.n]` so live docs and release claims do not break mid-TDD; remove `planned_steps` once implemented in Step 6.
   - `generated/doc-case-ledger.json` records line-sorted `"<docTarget>::<S-###>": "<topic-slug>@<steps-sha256>"` pairs (zero Merge-Queue combined-hash conflicts).
   - **Collision & rebase hijack safety:** `topic-slug` pinning plus closed bidirectional `doc_targets` prevents a doc page from silently attaching to another branch's `S-###` after a rebase renumbering (`S-495` → `S-496`). Running `pnpm --filter @kb-labs/docs-site docs:case-sync` auto-migrates `caseRefs` to the renumbered ID matching the pinned `topic-slug` (or fails closed if ambiguous). Never reference `historical` or `draft` cases in live docs.
2. **Compiled & Generated Code Truth (`snippets/` & `generated/*.json`):**
   - Multi-line TypeScript plugin/adapter examples live in `sites/web/apps/docs/snippets/**/*.ts`, compile against `@kb-labs/sdk` via `tsc --noEmit && tsc --noEmit -p tsconfig.snippets.json`, and render identically in EN/RU MDX, `.md`, and Docs MCP (`/mcp`) through `<CodeSnippet src="..." title="..." />`.
   - CLI examples, Node policy, error codes, CLI commands, and SDK exports come from allowlisted sources in `lib/doc-source-map.mjs` (`<CommandExamples />`, `<NodePolicy />`, `<ErrorCatalog />`, `<CliReference />`, `<SdkExports />`). MDX must never read arbitrary host paths outside the allowlist or `snippets/`.
3. **Heuristic Zone Staleness (`sitemap.config.json#owners` & `<C4Diagram>`):**
   - Narrow `owners` globs in `sitemap.config.json` and exact `.ts` file links in `lib/c4-diagrams.ts` power advisory review hints (`docs-staleness.mjs`).
   - Test files (`*.test.*`, `*.spec.*`, `__tests__`, `fixtures`, `e2e/`, `tools/kb-journey/`) and broad directory prefixes on C1/C2 diagrams are filtered out so PR review threads stay high-signal.

## 2. Editing & synchronization workflow

1. Inspect the modified `S-###` scenario(s), cited source files, and target doc pages (`content/en/`, `content/ru/`, and any `plugins|adapters/*/README.md` in `doc_targets`).
2. If CLI manifests, error catalog, or SDK exports changed (or you added a `<CodeSnippet />`), regenerate snapshots:
   ```bash
   pnpm --filter @kb-labs/docs-site docs:source-sync
   ```
3. Update the target EN and RU docs (plus compiled `snippets/*.ts` or package `README.md`) to match the `S-###` steps. If RU transcreation was updated (or EN had a non-semantic typo fix), stamp `sourceHash`:
   ```bash
   pnpm --filter @kb-labs/docs-site docs:ack-ru <tab/slug>
   ```
4. Reconcile `caseRefs` across `sitemap.config.json`, EN/RU MDX frontmatter, and `generated/doc-case-ledger.json`:
   ```bash
   pnpm --filter @kb-labs/docs-site docs:case-sync
   ```
5. Verify all mechanical checks and inspect the diff-scoped staleness summary:
   ```bash
   pnpm --filter @kb-labs/docs-site docs:source-check
   pnpm --filter @kb-labs/docs-site docs:case-check
   node sites/web/apps/docs/scripts/docs-audit.mjs
   pnpm --filter @kb-labs/docs-site typecheck
   pnpm --filter @kb-labs/docs-site test
   pnpm --filter @kb-labs/docs-site docs:staleness -- --git-diff --summary
   ```

Read `sites/web/apps/docs/CONVENTIONS.md` for full frontmatter, maturity badge, clean-break route rules, and localization rules.
