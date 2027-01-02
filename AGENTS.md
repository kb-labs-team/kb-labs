# KB Labs workspace

## Non-negotiable rules

- Product cases in `docs/qa/scenarios/` are the product truth (ADR-0050). Work is case-first TDD: first write or edit the case (user expectation, exact steps, observable outcomes), then tests top-down (e2e claiming `S-###.n`, then integration, then unit), and only then code. Never change user-visible behavior without a case change; when code or docs disagree with a case, the case wins. New `P0` user-facing scenarios must set `release: true` (enforced by `qa-release-truth` and the shrink-only `scripts/checks/qa-release-false-baseline.json` ratchet), and Journey specs must verify real end-to-end user outcomes plus a negative/failure path (no `--help`/`/health`-only Potemkin smoke). **No user-facing feature is accepted or mergeable until it has been verified in a real live run against live services/binaries (not unit or synthetic tests alone) AND covered by a real-data Journey using live services and `tools/kb-testservices` (`llm`, `github`, `s3`, `telegram`, `netproxy`, `releases`) with zero mocks.** PRs must document live run and Journey evidence in `## Live Verification & Real-Data Journey` (only non-user-facing docs/chore/refactor PRs may mark `N/A` with a reason). Follow the `intent-flow` skill (`.agents/skills/intent-flow/SKILL.md`) and check `docs/product/decisions.md` for the product decisions that bound a change.
- Keep dependency direction: `core` → `sdk`/`shared`/`core/plugin-*` → `cli`/`adapters` → `plugins` → `studio`.
- Internal dependencies use `workspace:*` only; never use `link:` or pinned internal versions.
- Treat every directory in `plugins/` as a plugin. Plugin pages use only `@kb-labs/sdk` and contracts, not Studio internals.
- Use `ILogger`/`ICache` from `@kb-labs/core-platform`; use `platform.logger` for a no-op logger. Do not use `as any`, `@ts-ignore`, duplicate types, or stub files to hide a problem.
- In tests, do not hand-roll `noopLogger` (`as unknown as ILogger`), `makeCache()` (`as unknown as ICache`), or `stubTransport` (`as unknown as IServiceTransport`). Reuse `NoOpLogger` (`@kb-labs/core-platform/noop`), `InMemoryCache` (`@kb-labs/core-platform/inmemory`), `@kb-labs/shared-testing` (`mockLogger`, `mockCache`, `mockStorage`, `mockLLM`, `mockServiceTransport`, `noopLogger`), or `@kb-labs/shared-testing-platform` (`createTestContext`, `setupTestPlatform`), and extend `@kb-labs/shared-testing` when a reusable double is missing. Never import `@kb-labs/shared-testing` into `core/*` packages.
- **Zero-Mock E2E & Protective Testing ([protective-testing-and-zero-mock-e2e.md](docs/standards/protective-testing-and-zero-mock-e2e.md), [`kb-labs-testing`](.agents/skills/kb-labs-testing/SKILL.md) skill):** Follow `kb-labs-testing` for layer coverage contracts, surface recipes (`CLI`, `REST`, `Core`, `Adapters`, `Workflows`, `Studio UI`, `Go`, `External 3rd-Party`), and shared testing packages (`@kb-labs/sdk/testing` for plugins & adapters, `@kb-labs/e2e-shared` & `@kb-labs/shared-testing-e2e` for E2E, `@kb-labs/testing-doubles` inside `services/*`/`e2e/*`, `@kb-labs/core-platform/{noop,inmemory}` for `core/*`). Apply the **2-Use Extraction Law**: move repeated helpers (2+ files) into the owning shared testing package instead of copy-pasting. Never mock KB Labs APIs, UI, or WebSockets inside `e2e/**` or `tools/kb-journey/**` (`0` `page.route`, `context.route`, `routeWebSocket`, `vi.mock`, `MSW`, `nock`; enforced by `check-e2e-zero-mocks` and shrinking burnlist). Never `vi.mock('../../http-client.js')` or own `core/` in CLI/REST tests. Never bypass UI buttons with `page.evaluate(fetch)` or `request.*` after asserting `.toBeVisible()`. Never write vacuous assertions (`expect(true).toBe(true)`, `status() < 500`, `if (await el.isVisible())`, or mock-call-only tests). External 3rd-party loopback doubles must enforce real protocol rules: use `strict-oauth-loopback.js` for OAuth (HTTPS CIMD + PKCE `S256`) and the shared Go pool `tools/kb-testservices` (`llm`, `github`, `s3`, `telegram`, `netproxy`) via `@kb-labs/sdk/testing` in adapters/plugins (`createTestServicesFixture`, `startTestServicesPool`, `resolveLiveContractTarget`), `@kb-labs/testing-doubles` in `services/*`/`e2e/*`, or `@kb-labs/e2e-shared/test-services.js` (`withExternalServices`) in Playwright. Keep the 5 provider suites dual-target with `KB_LIVE_CONTRACT=1` (`.github/workflows/nightly-live-provider-contracts.yml`) and add a regression in `tools/kb-testservices` first whenever nightly or production exposes protocol drift. Sabotage-check regression tests by temporarily breaking the target handler to confirm the test fails RED before reverting.
- Do not alter `devservices.yaml` port assignments, `devkit.yaml` categories/presets, or `pnpm-workspace.yaml` globs without a task-specific reason.
- Do not push directly to protected branches (`main`, `master`, `develop`, `rc/*`, `release/*`) or amend published commits without explicit user permission.

## Work safely

- Use `kb/<short-task-name>` for ordinary development and PR branches. Agents may push `kb/*` branches and open PRs without asking; pushing directly to `main`, `master`, `develop`, `rc/*`, or `release/*` still requires explicit user permission.
- Reserve `verify/<short-task-name>` for hosted verification that intentionally runs remote verification on push. Follow the generated ref names when using the remote verification tool. `verify-candidate/*` is a separate namespace and needs explicit push permission.
- Reserve `batch/<tag>` for an intentional full Journey batch. Use `batch/<tag>/cases/<base64url-case-ids>` or `batch/<tag>/areas/<area>` only when deliberately requesting that partial Journey selection. Never use `batch/*` for ordinary PRs: every push triggers the Journey batch workflow.
- Never push directly to `main`, `master`, `develop`, `rc/*`, or `release/*` without explicit user permission; follow standing permissions for `verify/*` and `batch/*`.
- Never bypass repository secret guards or Git hooks (`--no-verify`, `-n` on commit/merge/am, or `core.hooksPath` overrides are forbidden). Never stage `.env` files, private keys, or `.kb/run-artifacts/`, and never post unredacted credentials in PR or issue comments.
- When invoking external AI agent CLIs (`agy`, `codex`, `claude`) from non-login or automation shells, prepend any installed local proxy-wrapper shim directory (such as `$HOME/.local/share/netscope/bin`, or `$HOME/.local/bin` wrapper scripts like `agy-proxy` / `codex-proxy` when present) ahead of `$HOME/.local/bin` on `PATH` and resolve the CLI via `PATH` — never invoke the raw `$HOME/.local/bin/agy` binary directly and bypass a configured proxy wrapper, and never commit or log proxy URLs, ports, or credentials.
- Search before changing unfamiliar code. Prefer `rg`; use `pnpm kb mind ask --text "…" --agent` when semantic discovery is useful, but do not make it a mandatory gate for a small, well-scoped edit.
- Build in dependency order: `kb-devkit run build` (or `pnpm build`). For incremental verification use `kb-devkit run build --affected`. Never use `pnpm -r run build`.
- Start the workspace development stand with `scripts/dev-stand.sh setup` (first run) or `scripts/dev-stand.sh start` (later runs); use `status` and `stop` to inspect/manage it. The stand uses `.kb/devservices.stand.yaml` and an isolated local state directory. Optional local release registry service uses `.kb/devservices.verdaccio.yaml`. Do not start the retired multiprocess dev configs. For other local service configurations, use `kb-dev`; its repository hook requires `--config <path>` and `--net-offset <N>` for `start`, `restart`, and `ensure`.
- A bug fix needs a focused regression test when a practical test boundary exists. Do not add a test merely to satisfy a rule when the change is configuration or documentation only.
- When choosing, diagnosing, or changing GitHub CI checks, follow [kb-labs-ci](.agents/skills/kb-labs-ci/SKILL.md).
- Before opening or merging a PR that changes product cases, user-visible behavior, CLI/SDK/config surfaces, or architecture, declare `doc_targets` on affected scenarios in `docs/qa/scenarios/`, update target EN/RU docs (with `tsc --noEmit`-compiled `<CodeSnippet />` fixtures under `sites/web/apps/docs/snippets/` where code is taught) and any affected published `plugins|adapters/*/README.md`, and run `pnpm --filter @kb-labs/docs-site docs:source-sync`, `pnpm --filter @kb-labs/docs-site docs:case-sync`, and `pnpm --filter @kb-labs/docs-site docs:staleness -- --git-diff --summary`. Reply with an explicit no-change reason when a heuristic zone match needs no prose edit, and resolve Docs Bot PR review threads before enqueuing for merge.
- Go process-group/session spawning (`Setpgid`/`Setsid`) and Job Object calls must go through `github.com/kb-labs/clikit/proc/child` (enforced by `tools/kb-devkit/internal/launchrail`).
- Use the workspace CLI with `pnpm -s kb <command>`. The `kb` on PATH may target the installed platform. For JSON or pipelines, use `node ./cli/bin/dist/bin.js <command> --json` when built.
- Development configuration lives in `.kb/kb.config.json`. Keep its selected runtime mode unless the task calls for changing it; the `kb-dev` hook requires `--config <path>` and `--net-offset <N>` for `start`, `restart`, and `ensure`.

## Useful locations

- Cross-cutting ADRs: `docs/adr/`; module ADRs: `<module>/docs/adr/`.
- Shared skills live in `.agents/skills/`. Claude Code wrappers and selected DevKit distributable copies are generated from these canonical files; use `kb-devkit sync --source agent-guidance` to update them. Codex and Gemini CLI discover the canonical skills directly.
- Managed KB Labs skills under `.claude/skills/kb-labs-*/` must not be edited manually. Edit the canonical skill and run the sync command instead.
- Other task-specific Claude guidance under `.claude/skills/` remains versioned with the repository; keep per-user Claude state outside this directory.
- Documentation writing & Case-First sync: follow [CONVENTIONS.md](sites/web/apps/docs/CONVENTIONS.md), `.agents/skills/docs-authoring/SKILL.md` for JTBD/Diátaxis Markdown/MDX & package READMEs, and `.agents/skills/docs-source-sync/SKILL.md` for `doc_targets` (`doc-case-ledger.json`), compiled `snippets/*.ts`, source maps, and staleness checks.
- Journey specs, vertical shards, coverage audits, and `kb.qa-case-run/v3` evidence validation: follow [kb-labs-journey](.agents/skills/kb-labs-journey/SKILL.md).
- **Skill routing for cases & tests:**
  - Product behavior change (`intent → case → tests → code`): [intent-flow](.agents/skills/intent-flow/SKILL.md)
  - Writing or reviewing any tests, allowed doubles, `tools/kb-testservices`, or `KB_LIVE_CONTRACT=1`: [kb-labs-testing](.agents/skills/kb-labs-testing/SKILL.md)
  - Journey YAML specs, binary-backed Go suites, `shards.yaml`, coverage audit, and `kb.qa-case-run/v3`: [kb-labs-journey](.agents/skills/kb-labs-journey/SKILL.md)

## Claude Code guidance

Claude Code reads this shared guidance through the generated root `CLAUDE.md`. Use the workspace CLI for development:

```bash
pnpm -s kb <command>
```

`kb` from `~/.local/bin` targets the installed platform, not this checkout. Do not copy or symlink a development build there. `dev-kb` is an optional interactive-shell helper and is not available in non-interactive scripts. For JSON or pipelines, call the built workspace CLI directly:

```bash
node ./cli/bin/dist/bin.js <command> --json
```

The installer-managed runtime config `.kb/devservices.yaml` is machine-local and may be absent in a fresh checkout. Inspect available configuration before starting services; do not change port assignments to work around collisions. The committed workspace development stand is `.kb/devservices.stand.yaml`; optional Verdaccio is `.kb/devservices.verdaccio.yaml`.

Treat releases as explicit user-authorized operations. Use the `release-prepare` workflow with a named flow (`platform` or `sdk`) for an actual release. Do not publish, create/push a tag, or bypass release checks without explicit authorization.

The legacy Claude skill files under `.claude/skills/` remain available for task-specific guidance. Canonical shared skills are selected for Claude Code through `.agents/skill-sync.json`; per-user settings stay outside the repository.

## Common commands

```bash
pnpm build
pnpm check
kb-devkit run build --affected
pnpm --filter <package> test
kb-dev status
```
