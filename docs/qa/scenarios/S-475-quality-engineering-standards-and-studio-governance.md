---
id: S-475
title: Quality v2 polyglot telemetry, architectural boundaries, scoped debt ceilings, agent diff guardrails, and Studio governance
persona: tech-lead
area: quality
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [cli, api, studio, agent]
---

## User value

As a tech lead or coding agent working in any polyglot repository on KB Labs, I want deterministic codebase anatomy and retroactive Git trends, clear architectural zone boundaries, Tornhill file-modularity hotspots, shrink-only scoped debt ceilings persisted in `.kb/quality.json`, a calm Product-First Studio governance UI in EN/RU, and sub-second diff-centric CLI/MCP guardrails — cleanly separated from `@kb-labs/qa` behavioral test verification.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Reads and persists repo policy/debt ceilings in `.kb/quality.json`, stores commit-keyed history in `documentDatabase` (`history` collection), coordinates scans via `cache` singleflight locks, and auto-detects `kb-devkit` and `knip` when present. |
| `secured` | supported | Enforces Tier-1 `plugin:@kb-labs/quality:access` for reads, Tier-2 `ratchet-tighten` (`defaultGrant: 'developer'`) for downward debt-ceiling tightening and provider scan refreshes, and Tier-2 `manage` (`defaultGrant: 'admin'`) for policy/budget changes and freezing/raising ceilings; degrades gracefully to patch-copy mode on read-only workspaces. |

## Prerequisites

- Plugin `@kb-labs/quality` loaded with `cache` and `documentDatabase` platform capabilities.
- Target repository checkout (Git worktree/repository, shallow clone, or non-Git directory fallback), optionally containing `devkit.yaml` + `kb-devkit` and/or `knip`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-475.1 | Run `kb-devkit deps --json`, `kb-devkit stats --json`, and `kb-devkit check --fast [--package <pkg> --package-only] --json` across workspaces with clean graphs, circular dependencies, and non-`@kb-labs/*` package scopes (`allowed_deps`, `forbidden_deps`, `allowed_imports`, `forbidden_imports`, `isolate_peers`). | `deps --json` and `stats --json` always emit structured JSON `data` payloads even when circular dependencies or check errors cause nonzero exit status. `check --fast` runs all built-in Go structural/boundary/circular/studio-standards rules plus `fast: true` offline custom checks without spawning heavy workspace test/build/network suites. Neutral boundary fields enforce cross-package and sibling-isolation rules for arbitrary package scopes, while legacy `*_kb_*` keys remain backward-compatible. |
| S-475.2 | Run `kb quality overview show --window 30d --json` and `GET /v1/plugins/quality/overview?window=30d` on a Git repository (including git worktrees, protected filenames, and shallow clones), a repo without `devkit.yaml` or `knip`, and a non-Git directory. | Line counts (`codeLines`, `commentLines`, `blankLines`), language/zone breakdown, and `testToProdRatio` are 100% deterministic across repeated runs (zero random sampling). Git repositories return reverse-`numstat` historical trend points and persist commit-keyed records in `documentDatabase` (`history`). Unread/protected files and gitlinks are skipped safely without aborting the scan. Missing, unrun, or failing providers (`devkit`, `knip`) report explicit `unavailable` / `not-scanned` / `error` status and are never coerced into `100` or `"All standards met"`. |
| S-475.3 | Run `kb quality brief show --paths <csv> --json` before editing and `kb quality diff [--base <ref>] [--staged] --json` after introducing clean changes, untracked oversized files, diff-guard breaches, zone boundary violations, or `-M` file renames. | `brief show` returns per-file line-budget headroom, hotspot decomposition directives, architectural zone import rules, and active scoped debt ceilings. `diff` resolves `git merge-base` (plus untracked non-ignored files in working-tree mode, or index blobs in `--staged` mode, and compares renamed files against their pre-rename baseline), passes (`exit 0`) on compliant changes, and fails (`exit 1`) on breaches with product error code `QUALITY_GATE_FAILED` and `S-203.2` `error.diagnostics` (`code`, `severity`, `path`, `line`, `message`, `hint`). |
| S-475.4 | Exercise `GET /v1/plugins/quality/settings`, `POST /v1/plugins/quality/settings/preview` (lowering a budget, raising a budget below an existing ceiling, and reaching zero violations), `PUT /v1/plugins/quality/settings`, `POST /v1/plugins/quality/ratchets`, `kb quality debt list --json`, and `kb quality ratchet update --action tighten\|freeze\|lock-strict --json` as `viewer`, `developer`, and `project-admin`. | `preview` returns accurate affected-file counts and recommends freezing a new ceiling on threshold reduction, tightening an existing ceiling on threshold increase, or locking strict (`0`) when zero violations remain. Policy mutations write deterministic key-sorted `.kb/quality.json` (`kb.quality-policy/1`). Scoped debt ceilings (`{ [path]: count }`) block introducing violations in unlisted clean paths even when total count stays flat. `viewer` receives `403 KB_AUTH_FORBIDDEN` on all mutations/refreshes; `developer` can refresh providers and tighten ceilings downward (`ratchet-tighten`) but receives `403 KB_AUTH_FORBIDDEN` on `PUT /settings` or `freeze` (`manage`); `project-admin` can execute all governance actions. |
| S-475.5 | Open `/p/quality` (`Overview`, `Architecture`, `Hotspots`, `Standards`, and `/p/quality?view=settings`) across desktop (`1440×900`), tablet, and mobile (`390×844`) in `en` and `ru` locales. | `Overview` renders the qualitative Verdict strip, 4-item `UIMetricBand`, throttled `UIChartCard`, zone/language anatomy, Top 5 Hotspots, and Active Debt Ceilings without nested-card clutter. `Architecture` renders the CSS Grid Topological Layer Stack with interactive Zone Focus Mode and distinguishes amber under-ceiling edges from red active breaches. `Hotspots` and `Standards` open `UIDrawer` inspectors with copyable `Agent Refactoring Brief` (`Copy agent brief`) and keep `Knip` dead-code checks inside `Standards`. `?view=settings` renders narrow `840px` human form controls with sticky dirty Save/Discard bar for admins and a calm read-only state for non-admins. Russian UI uses native transcreation (`Потолки техдолга`, `Горячие точки`, `Тесты к прод-коду`, `Без связей внутри`) and 3-form ICU plurals with zero CLI flag leaks. |
| S-475.6 | As an agent or `developer` (`ratchet-tighten`, without `manage`), submit a debt-ceiling exception request via `kb quality ratchet request --standard <id> --reason "<why>" --json` or `POST /v1/plugins/quality/ratchets/requests` (or Studio `Standards` `Request ceiling`), answer the decision in Studio `/p/activity` (`For you` / `activity.interaction.answer` with `approve-freeze` or `reject-decompose`), and reconcile via `kb quality ratchet sync --json` or `POST /v1/plugins/quality/ratchets/requests/sync`. | Creating a request requires `ratchet-tighten` (`viewer` receives `403 KB_AUTH_FORBIDDEN`), rejects clean standards (`currentCount === 0`) or blank reasons with `400 KB_RUNTIME_INPUT_INVALID`, leaves `.kb/quality.json` untouched while pending, creates a `waiting` `ActivityRecord` with clickable `quality-standard` reference (`entityRef: { kind: 'quality-standard', id: <slug> }`), and opens an `operatorOnly: true` choice `ActivityInteraction` (`['approve-freeze', 'reject-decompose']`) that rejects machine self-approval. When an operator approves (`approve-freeze`), reconciliation freezes the scoped debt ceiling in `.kb/quality.json`, acknowledges the receipt, completes the `ActivityRecord`, and records a `quality.ceiling.frozen` event; when rejected (`reject-decompose`), `.kb/quality.json` remains unchanged and the `ActivityRecord` closes `cancelled`. |
| S-475.7 | Run read-only quality scans (`overview show`, `brief show`, `diff`, `debt list`, `GET /overview`, `GET /architecture`, `GET /hotspots`, `GET /standards`), execute governance mutations (`PUT /v1/plugins/quality/settings`, `POST /v1/plugins/quality/ratchets`, `kb quality ratchet update --action lock-strict`), and resolve `quality-standard` Activity references via `GET /v1/plugins/quality/references/standards/:id` and `/p/quality?tab=standards&standard=<slug>`. | Read-only scans and diff checks emit **zero** `Activity` records or events. Governance mutations (`quality.policy.updated`, `quality.ceiling.frozen`, `quality.ceiling.tightened`, `quality.ceiling.locked-strict`) publish concise `ActivityEvent` milestones to `Activity → History` with `quality-standard` references when `platform.activity` is available and fail open without breaking mutations when `platform.activity` is absent. `GET /v1/plugins/quality/references/standards/:id` returns `200` for valid active standard slugs and `404 KB_RUNTIME_RESOURCE_NOT_FOUND` for unknown slugs, and Studio `Standards` opens `StandardViolationsDrawer` for both raw IDs and Activity reference slugs. |

## References

- [S-375](./S-375-platform-and-marketplace-release-boundaries.md)
- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)
- [ADR-0062](../../adr/0062-studio-and-plugin-internationalization.md)
- [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [ADR-0065](../../adr/0065-execution-scoped-plugin-settings-and-user-preferences.md)
