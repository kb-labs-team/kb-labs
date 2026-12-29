# QA and E2E strategy

The release test pyramid separates deterministic launcher correctness from
network and service behaviour. A broad end-to-end job must not be the only
place that tells us a package manifest or generated configuration is wrong.

## Ownership by shard

> **Zero-Mock E2E policy (2026-12-27):** Every test under `e2e/**` and `tools/kb-journey/**` must run against real KB Labs services with **zero** `page.route`, `context.route`, `routeWebSocket`, `vi.mock`, `MSW`, or UI-button `fetch()` bypasses. See the normative standard [protective-testing-and-zero-mock-e2e.md](../standards/protective-testing-and-zero-mock-e2e.md), enforced by `scripts/checks/check-e2e-zero-mocks.mjs` and its shrink-only burnlist.

| Shard | Owns | Evidence | Network |
| --- | --- | --- | --- |
| launcher resolver | compatibility, pins, providers, topology and exact plan | `tools/kb-create/v2/{catalog,resolve}` tests | none |
| launcher render/verify | `kb.config.jsonc`, `devservices.yaml`, ports and graph equality | `v2/render`, `v2/verify` tests | none |
| launcher lifecycle | apply/update/uninstall/rollback, receipt and snapshot recovery | `v2/runtime`, `v2/lifecycle`, `v2/journey` tests | none/offline fixtures |
| manifest/doctor | package requirements, missing values, safe repair and redaction | `v2/installed`, `v2/doctor` tests | none |
| release smoke | exact public candidate tarballs and config render | platform tag workflow `launcher-smoke` | npm only |
| service E2E | startup, readiness and cross-service behaviour | `e2e/<domain>/scenarios/*` | isolated Docker/resources |
| product E2E | domain UI/API/workflow behaviour | owning Playwright shard | isolated Docker/resources |

Each shard owns its roots, ports, artifact namespace and cleanup. The E2E
selector chooses affected zones from the PR diff; changes to global E2E/CI or
launcher topology fail safe to the broader set. A flaky test is repaired in
the shard that owns its mutable resource, not by increasing a global timeout.

## External-service pool, snapshot secret guard, and release-truth gates

- **Shared external-service pool (`tools/kb-testservices`):** Reusable Go
  loopback pool (`kb.test-services/v1`) providing external 3rd-party
  wire-protocol doubles (`llm`, `github`, `s3`, `telegram`, `netproxy`) with
  zero backdoors into internal KB Labs DB, sessions, or workflows. Enforces AWS
  SigV4 HMAC-SHA256 and body SHA-256 verification for ordinary signed payloads
  in `services/s3` (rejecting wrong `accessKeyId` and wrong `secretAccessKey`
  with `403`; `UNSIGNED-PAYLOAD` and `STREAMING-*` skip body-digest
  recomputation), persisted GitHub entities in `services/github` (`POST /issues`,
  `404` on nonexistent issues/comments, PR `html_url`/`node_id`, repo-wide
  `/actions/runs` filtering/pagination, and strict GraphQL
  `enablePullRequestAutoMerge` root mutation + variable binding + `mergeMethod`
  enum validation), protocol-double integration coverage for `llm` in
  `adapters/vibeproxy` and `adapters/openai`, race-free snapshot encoding in
  `services/github` and `services/telegram`, dynamic secret redaction
  (including generated GitHub installation tokens and JSON credential fields),
  and fail-closed `Verify()` (`truncated: true`, `ok: false`) if the 500-event
  ring buffer evicts earlier events. TypeScript tests consume it via
  `@kb-labs/testing-doubles` (which auto-rebuilds
  `tools/kb-testservices/kb-testservices` on demand when missing or older than
  `go.mod`/`*.go` sources), and Playwright suites via
  `@kb-labs/e2e-shared/test-services.js` (which rejects duplicate unnamed kinds
  and exposes `byName`).
- **Snapshot fail-closed secret guard:**
  `tools/kb-journey/internal/snapshot/snapshot.go` rejects `*.key`, `.env`, and
  `.env.*` (allowing `.env.example`, `.env.sample`, and `.env.template`) during
  snapshot creation, with staged CoW re-validation before publication. For
  `secretstate` private records, identity-only `secret-state.json` records
  (`installation.id`) are allowed, while secret-bearing, bootstrap-state, or
  malformed records and interrupted-write temp files (`.secret-state-*`,
  `.secret-state.json.tmp-*`) fail closed. Secured-topology snapshot
  reprovisioning and `shards.yaml` `topology`/`platforms`/`fixtures` metadata
  are not active yet; they are deferred to a dedicated follow-up once CI routing
  is wired, `kb-create` suppresses initial password logging, and `snapshot`
  handles fresh per-run secrets.
- **Release-truth ratchet, AST guard & per-scenario No-Potemkin guard:**
  `scripts/checks/check-qa-release-truth.mjs` (registered as `qa-release-truth`
  in `devkit.yaml`) enforces explicit `release: true|false` frontmatter, aligns
  frontmatter parsing with `plugins/qa/src/core/cases/catalog.ts` (quoted
  scalars, frontmatter `id:`, filename mismatch detection), and blocks any new
  `P0` scenario marked `release: false`. Both
  `scripts/checks/qa-release-false-baseline.json` and the shared JSON
  `plugins/qa/src/core/cases/release-claim-baseline.json` (imported by
  `release-claim-baseline.ts`) are unconditionally shrink-only under
  `scripts/checks/check-no-baseline-growth.mjs` (no `approvedBy` bypass).
  `tools/kb-journey/internal/guard/guard_test.go` uses Go AST analysis
  (rejecting syntax-only `exec.Command(..., "--check")` and unexecuted/discarded
  `_ = exec.Command(...)`) and enforces function-level claim association so
  every claiming `FuncDecl` in `_suite.go` and `_test.go` either executes a
  real harness directly or calls a reachable package-local real-harness helper
  (falling back to file-level only when claims appear solely outside function
  bodies). Its per-scenario No-Potemkin guard requires both a product-invoking
  step and a substantive assertion (rejecting inline `marketplace install`, pure
  `fs`/`git` setup including `writeFile` and `commitAll`, `--help`, `/health`,
  and empty or `noSecret`-only `expect` blocks, while expanding non-boilerplate
  `uses:` composite steps). For Release Train (`S-396`), `S-396.6` tracks the
  CLI plan/validation contract and `S-396.7` tracks the Studio Releases 3-step
  `Plan → Verify → Approve & Ship` UI journey.

## Required release evidence

1. `make e2e` and `go test -race -count=1 ./...` from `tools/kb-create` pass
   for launcher changes.
2. Manifest emission, index sealing and index-byte binding pass for a platform
   candidate.
3. The candidate clean-install smoke applies the published canary index and
   confirms generated config/service graph files.
4. Affected service/product E2E shards pass; failures retain their scenario
   summaries and diagnostics.
5. Stable promotion is followed by one clean install through the released
   binary and stable pointer.

## Manual scenarios

`docs/qa/scenarios/` is the source of truth for user-facing cases and stable step IDs. Tests claim the steps they verify next to the test; a claim is evidence only when the corresponding test ran and its result is retained. Unit claims cannot satisfy user-flow steps in release cases. Use `kb qa cases` to compare case steps, claims, and run results. Record manual observations in `docs/qa/runs/YYYY-MM-DD.md` with:

- release tag and immutable release-index digest;
- case and step IDs, mode, commands/results, and `logPath`;
- diagnostic dossier path on failure;
- a linked issue and the owning regression test/shard for every defect.

## Local commands

```bash
# Launcher contracts and offline journeys.
cd tools/kb-create
go test -race -count=1 ./...

# Workspace build in dependency order.
pnpm build

# Repository E2E entry point.
make e2e
```

Use a real npm candidate only for release smoke. Local package fixtures are
the default for launcher regression because they are faster, deterministic and
make failure diagnosis reproducible.
