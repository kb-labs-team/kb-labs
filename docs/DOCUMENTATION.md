# KB Labs documentation map

Product scenarios in [`docs/qa/scenarios/`](qa/scenarios/) (`S-###` and `PC-###`) and recorded owner decisions in [`docs/product/decisions.md`](product/decisions.md) are the root specification of user-visible product truth ([ADR-0050](adr/0050-product-cases-are-the-specification.md)). When code, tests, or prose documentation disagree with an accepted product case, the product case prevails — update implementation and derived docs in the same change as the contract.

## Documentation surfaces

1. **Public user & operator docs (`sites/web/apps/docs/`)** — bilingual EN/RU Next.js docs site, raw `.md` endpoints, `/llms.txt`, and `/mcp` Docs MCP server. Governed by [`sites/web/apps/docs/CONVENTIONS.md`](../sites/web/apps/docs/CONVENTIONS.md), compiled TypeScript fixtures (`sites/web/apps/docs/snippets/`), generated source snapshots (`sites/web/apps/docs/generated/*.json`), and the Case-First truth ledger (`sites/web/apps/docs/generated/doc-case-ledger.json`).
2. **Published extension READMEs (`plugins/*/README.md`, `adapters/*/README.md`)** — package-level documentation shipped to npm and rendered in Studio Marketplace; linked from scenarios via `doc_targets`.
3. **Internal engineering & release record (`docs/`)** — QA catalog, product decisions, ADRs, architecture targets, and release runbooks below.

## Start here (`docs/`)

- [Product decisions](product/decisions.md) — dated owner decisions bounding scope, plugin tiers, modes, roles, and maturity labels.
- [QA scenarios](qa/README.md) — maintained product cases (`S-###`, `PC-###`), `doc_targets` bindings, and `kb.qa-case-run/v3` release evidence.
- [QA and E2E strategy](qa/TESTING-STRATEGY.md) — test shard ownership and protective zero-mock testing rules.
- [Launcher lifecycle](guides/installation-flow.md) — public V2 install, update, recovery, diagnostics, and ownership model.
- [Release process](RELEASE-PROCESS.md) — SDK/platform/binary order, candidate gates, promotion, and failure handling.

## Architecture and decisions

- `architecture/` — current cross-cutting architecture guides.
- `adr/` — accepted decisions. ADRs retain their historical context; their implementation references must point at the active code path.
- `plans/` — proposals and historical work plans. A plan is not a public contract until it is reflected in product cases, implementation, and a current guide.

## Documentation rules

1. Every user-visible `S-###` / `PC-###` scenario change declares `doc_targets` (or `doc_targets: []` for internal invariants) and updates its target docs, compiled `<CodeSnippet />` fixtures, and `generated/doc-case-ledger.json` (`pnpm --filter @kb-labs/docs-site docs:case-sync`) in the same change.
2. Public commands, flags, SDK hooks, and file names must be verified against current `--help`, `@kb-labs/sdk` TypeScript types (`tsc --noEmit`), and tests. Do not document removed V1 commands or unshipped capabilities as active; use `maturity: "beta"` on Enterprise scale-out guides per `CONVENTIONS.md`.
3. Launcher documentation uses V2 terms: sealed release index, request, plan, receipt, snapshot, and manifest-derived configuration. Never expose internal monorepo `kb-devkit` as an end-user CLI tool.
4. Keep secrets out of examples, logs, acceptance records, and docs. Use environment-variable references instead.
5. Mark preserved proposals and superseded flows as historical at the top of the file; never reference `status: historical` or `status: draft` scenarios in live public documentation.
6. Release/QA documentation links every gate to its owning workflow or test.
