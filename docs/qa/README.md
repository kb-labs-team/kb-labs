# KB Labs — QA case catalog

`docs/qa/scenarios/*.md` is the source of truth for user-facing product cases. A case describes an observable user outcome, its prerequisites, and stable step IDs. Coverage is derived from test claims and actual run results; case files do not declare their own automation or coverage.

## Case-first workflow

1. **Catalog:** add or update the user case in `scenarios/` first. Keep `id` stable and assign each step a stable ID such as `S-010.4`. Expected outcomes must be visible and checkable.
2. **Claims:** tests declare the exact steps they verify next to the test: journey step metadata uses `cases=["S-010.4"]`; Playwright titles include `@S-020.3`; Go and Vitest tests use `// case: S-023.2` immediately above the test.
3. **Run:** execute the relevant journey or test suite and retain its result JSON. A claim alone does not prove a step passed. All E2E and Journey specs must obey [Protective Testing & Zero-Mock E2E](../standards/protective-testing-and-zero-mock-e2e.md): zero mocks of KB Labs APIs/WS, real DOM clicks (no `fetch()` button bypass), strict 3rd-party protocol doubles, exact assertions, and sabotage verification.
4. **Coverage:** use `kb qa cases` to compare the catalog, claims, and run results. Steps report PASS, FAIL, NOT RUN, or NOT COVERED; a case passes only when every step passes. Unknown case or step IDs are errors.

Use `kb qa cases inventory show --json` to review the current obligation and claim map before planning matrix work. It reports case-step metadata and source-backed claim owners, then marks profile dimensions that individual Markdown files do not declare while resolving required Release 1 profiles from `@kb-labs/qa` settings (`plugins.qa` in `kb.config.jsonc` / `manifest.settings` defaults). Release 1 requires both `local` runs on macOS and Linux and `secured` self-hosted runs on Linux. The inventory reports the execution-model policy (`in-process`, `subprocess`, `worker-pool` where declared on the step) and intentionally does not infer OS/runtime/backend coverage, selected components, request or config provenance, candidate identity, or run results from a source claim. Those remain explicit gaps until declared and linked to run evidence.

Cases may add a `## Profile applicability` table to declare execution models for specific steps. For example, `S-243.6` and `S-243.7` each list `in-process, subprocess, worker-pool`. The inventory reports these as declared expectations with evaluation `NOT EVALUATED`; this declaration does not report a run result or imply OS coverage. OS and runtime remain separate dimensions.

A test claim records its kind (`journey`, `e2e`, or `unit`). A unit claim cannot satisfy a user-flow step in a release case. Coverage checks gate every applicable `release: true` case for the requested mode, including cases with `status: planned`; each step needs a passing journey/e2e result and the case must be `active`. Release 1 gates both `local` and `secured` modes across their required profiles. A planned release case blocks the verdict even after its behavior steps pass; activate it only after installed journey evidence verifies its user-visible behavior. Cases with `release: false` remain outside the release verdict and are categorized by `scope` (`r1` debt, `post-r1` backlog, or `internal` invariants). Historical cases are retained as design records; if one remains marked `release: true`, it remains a release obligation until it is active and its evidence passes.

Workflow, MCP, and Studio are optional selections. Verify their release cases
with the relevant component selected, and verify the CLI-only installation
separately. The current case schema and coverage tooling do not encode or gate
component selection; a release review must check those profiles explicitly.

The decisions that bound the catalog (release scope, roles, adapter defaults, scheduling) are logged in [`docs/product/decisions.md`](../product/decisions.md). The step-by-step procedure for agents is the `intent-flow` skill.

## Frontmatter

Each case uses `id`, `title`, `persona`, `area`, `priority` (`P0`/`P1`/`P2`), `status` (`active`/`planned`/`draft`/`historical`), `release` (`true`/`false`), `modes` (`local`/`secured`), and `surfaces` (`cli`/`studio`/`api`/`agent`), plus optional `scope` (`r1`/`post-r1`/`internal`), `covers` (`string[]` surface identifiers such as `plugin:@kb-labs/qa` or `cli:kb qa verify`), `doc_targets` (`string[]` canonical `sites/web/apps/docs` slugs, published `plugins|adapters/<pkg>/README.md`, or `docs/<path>.md` bound in `sites/web/apps/docs/generated/doc-case-ledger.json`; use `doc_targets: []` for internal non-user-visible cases), and `planned_steps` (`string[]` WIP step IDs such as `[S-477.8]` temporarily excluded from the live docs digest and release claim baseline while adding new steps to an `active` case during Stage-1 TDD). **New `P0` scenarios must set `release: true`** (enforced by `scripts/checks/check-qa-release-truth.mjs` and the shrink-only `scripts/checks/qa-release-false-baseline.json` ratchet), and filename prefixes (`S-###-<topic>.md`) must match frontmatter `id` with no duplicate IDs across files. Draft cases are product proposals and must set `release: false`; they remain out of coverage gates and live docs until accepted. Do not add `automation` or `e2e` fields. Historical duplicate records may include `superseded_by: S-023` to point to the active case that now owns that capability and must not declare `doc_targets` or be referenced by live docs. Keep the superseding case ID valid and stable; `superseded_by` does not change the historical status.

## Cases

The authoritative catalog is the frontmatter and steps in the
[`scenarios/`](./scenarios/) directory. Use `kb qa cases list --json` for a
current machine-readable list and `kb qa cases inventory show --json` for step
claims. A static copy of the metadata is deliberately not maintained here.

## Manual run records

Manual observations can be recorded in `runs/YYYY-MM-DD.md` with the release/index identity, mode, case and step IDs, observed results, and linked defects. Run records are evidence; they do not replace claims or the catalog.

### Evidence-backed coverage pilot

`kb.qa-case-run/v2` remains supported by the existing coverage command. To require candidate, profile, configuration, and log evidence, use `--evidence` with the new `kb.qa-case-run/v3` envelope. A v2 run is rejected in this mode; missing v3 evidence stays incomplete and cannot make the release verdict pass.

```json
{
  "schema": "kb.qa-case-run/v3",
  "runId": "journey-local-001",
  "mode": "local",
  "candidateId": "sha256:release-manifest-digest",
  "profile": { "os": "linux-x64", "runtime": "node-24", "surface": "cli" },
  "claims": [
    { "claimId": "PC-001.4", "kind": "journey", "status": "PASS", "configRef": "artifacts/redacted-config.json", "configDigest": "<64-character SHA-256 hex>", "logRef": "artifacts/step-PC-001.4.log", "logDigest": "<64-character SHA-256 hex>" }
  ]
}
```

Replace each `<64-character SHA-256 hex>` with the first field printed by `shasum -a 256 artifacts/redacted-config.json` or `shasum -a 256 artifacts/step-PC-001.4.log`. Keep those artifact files in a directory beneath the directory containing `evidence.json`; store only a redacted configuration snapshot there.

The evidence plan is supplied independently of the run result:

```json
{
  "schema": "kb.qa-evidence-plan/v1",
  "mode": "local",
  "candidateId": "sha256:release-manifest-digest",
  "profile": { "os": "linux-x64", "runtime": "node-24", "surface": "cli" }
}
```

Run `kb qa coverage show --level release --mode local --evidence --evidence-plan expected.json --run evidence.json --json`. Each reference is a relative file path from the run JSON; the CLI requires the file to exist beneath that directory and verifies its SHA-256 digest. Coverage v2 reports behavior status and evidence status separately; `FAIL` remains a product failure, while `INCOMPLETE` evidence prevents `releasePassed` even if behavior passed. Candidate and profile values must match the independent plan for every supplied run, and the required matrix must contain at least one applicable `release: true` step. Returned artifact links include each run ID and run-record root, so repeated relative paths from different attempts remain distinguishable. The envelope contains references and digests, never configuration values or log contents.
