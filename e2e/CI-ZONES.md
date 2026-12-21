# E2E zones

Each E2E domain owns a `ci.zone.json` next to its suite. The manifest answers
one question: which source paths require this suite to run?

```json
{
  "zone": "mind",
  "watch": ["plugins/mind/**", "e2e/mind/**"],
  "suites": ["e2e-mind"]
}
```

`scripts/ci/resolve-e2e-zones.mjs` evaluates the complete diff from the PR's
base SHA to the merge commit tested by CI. It uses Git rename detection and
matches both the old and new path of a move. A rename from an owned path to an
unowned path selects the old zone and produces a PR warning.

`e2e/_global/ci.zone.json` owns shared infrastructure. Its matches select every
zone. Add a path there only when it can affect every platform E2E suite.

The CI test-plan comment is report-only while coverage is audited. A warning for
an unowned production path is actionable: add the path to the zone that tests
it, or add a new E2E zone.

## Compose overlays for platform E2E

Local platform E2E uses the shared base and the platform fixture overlay:

```bash
docker compose -f e2e/docker-compose.yml -f e2e/docker-compose.platform.yml up -d --no-build platform
```

This keeps the base's `verdaccio-storage` named volume. Hosted Docker E2E adds
`e2e/docker-compose.ci.yml`, optionally `e2e/docker-compose.fast-ci.yml`, and
then the platform overlay, followed by any suite-specific overlay. Local startup also requires the candidate binaries to be staged by the E2E platform
build step. Browser E2E adds the platform overlay to its supplied compose files. The platform overlay owns the candidate
binary origin and readiness marker check.

The full installer Journey uses `e2e/docker-compose.yml` with
`e2e/journey/docker-compose.yml`; its origin serves the release bundle. The Go
launcher uses its base, CI, and launcher compose files and does not use the
platform overlay.

## Test layer boundaries

Use this table to decide whether a test belongs in a Domain E2E zone, unit/in-process integration, or canonical `tools/kb-journey`:

| Layer | Where | What belongs here | What does NOT belong here |
|---|---|---|---|
| **Unit & In-Process Integration** | `<pkg>/__tests__`, Go `*_test.go`, `services/host/app/src/__tests__/secured-host-smoke.integration.test.ts` | Pure logic, parsers, schemas, security unit checks, single-service & in-process host perimeter smoke (<10s, runs on every PR). | Full browser UI flows, Docker compose stacks, `kb-create install` from tarball/registry. |
| **Domain E2E** | `e2e/<domain>/` (Playwright against pre-booted secured Docker platform) | Single-domain HTTP/WS/SSE/MCP/UI **contracts, edge cases, status codes (`400`/`401`/`403`/`404`/`409`/`429`), RBAC/permissions, multi-tenant isolation, CSRF/OAuth/cookies, Studio widget rendering**. | `kb-create` install/upgrade/rollback, fresh-machine bootstrap, cross-release compatibility. |
| **User Journeys (canonical)** | `tools/kb-journey/suites/**/*.journey.yaml` & Go suites | **End-to-end user lifecycle from a clean machine** (`S-###` release cases): `kb-create install` (local & secured), upgrade/rollback/doctor, `kb marketplace install/sync`, authoring/linking a local plugin, real CLI + Studio chains (`commit`, `workflow`, `mind`, `ops`) across Linux & macOS. | Exhaustive HTTP status-code matrices or low-level API edge cases (those live in Domain E2E or integration tests). |
| **Legacy Python Journey** | `e2e/journey/` | **FROZEN** — keep existing cases passing until Stage 3 Go `kb-journey` cutover deletes it. | **NO new tests, fixtures, or step modules ever.** |
