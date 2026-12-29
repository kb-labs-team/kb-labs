# @kb-labs/qa

Product-case catalog verification, unmapped surface discovery, fail-closed release readiness, flaky E2E tracking, and browser-gated case review for KB Labs.

Codebase engineering health (polyglot LOC anatomy, hotspots, architectural boundaries, and `kb-devkit` static checks) lives in `@kb-labs/quality`.

---

## Overview

`@kb-labs/qa` treats `docs/qa/scenarios/*.md` as the product truth (`ADR-0050`, `ADR-0073`):

- **Product case catalog & release matrix** — evaluates every case across required Release 1 profiles (`local-linux`, `local-macos`, `secured-linux`), separating verified release obligations from release blockers, outside-release cases (`release-debt`, `backlog`, `internal`), and archived cases.
- **Unmapped surface discovery** — scans plugins, CLI commands, `kb-create` subcommands, service HTTP routes, adapters, and untagged E2E specs to highlight public product surfaces lacking a scenario.
- **Asymmetric case & test protection** — monotonic test additions (`baseProtected <= currentProtected`) pass `kb qa verify run` automatically without human review, while edits to active expectations or scope relaxations open an `operatorOnly: true` approval request in Studio `Activity Center` (`For you`) synchronized 1:1 with Studio `/p/qa?tab=review` (rejecting CLI/MCP, API tokens, and `secured` self-approvals).
- **Honest runs & flaky history** — tracks `kb.qa-case-run/v3` evidence, CI dossiers, and flaky E2E specs without false-green empty states.

---

## Configuration (`kb.config.jsonc`)

All settings live under `plugins.qa` in `kb.config.jsonc` (no separate QA config files). Personal display overrides (`defaultScope`, `attentionMode`) are user-overridable per `ADR-0065`.

```jsonc
{
  "plugins": {
    "qa": {
      "casesPath": "docs/qa/scenarios",
      "profiles": {
        "local-linux": { "mode": "local", "os": "linux", "topology": "local", "required": true },
        "local-macos": { "mode": "local", "os": "macos", "topology": "local", "required": true },
        "secured-linux": { "mode": "secured", "os": "linux", "topology": "self-hosted", "required": true }
      },
      "executionModels": ["in-process", "subprocess", "worker-pool"],
      "gates": {
        "requireCaseForNewSurfaces": true,
        "requireFailureProofForNewE2e": true,
        "autoAllowTestAdditions": true
      },
      "ci": {
        "provider": "github-actions",
        "repository": "kb-labs-team/kb-labs",
        "dataBranch": "ci-data",
        "artifactRetentionDays": 90,
        "workflows": ["e2e-platform.yml"]
      },
      "defaultScope": "release",
      "attentionMode": "pending"
    }
  }
}
```

---

## CLI & MCP Commands

Every CLI command uses verb-last naming and flag-only inputs so MCP auto-projection (`kb-labs-qa__qa_*`) works identically:

### Agent pre-edit brief & post-edit verification

```bash
# Inspect governing product cases, profile obligations, and unmapped surfaces for target paths
pnpm -s kb qa brief show --paths tools/kb-create --json
pnpm -s kb qa brief show --case S-187 --json

# Verify catalog integrity and asymmetric protection against a Git base revision
pnpm -s kb qa verify run --base HEAD --json
```

### Case review proposals

```bash
# Open a proposal when changing an active product case expectation or release scope
pnpm -s kb qa proposal create --case S-187 --reason "Split repeat install over existing version" --json

# List pending or decided proposals (accept/defer decisions are restricted to Studio browser sessions)
pnpm -s kb qa proposal list --status pending --json
```

### Catalog, claim inventory & coverage

```bash
pnpm -s kb qa cases list --json
pnpm -s kb qa cases inventory show --json
pnpm -s kb qa cases validate --json
pnpm -s kb qa coverage show --level release --mode local --evidence --evidence-plan expected.json --run evidence.json --json
```

### CI dossiers & E2E flaky history

```bash
pnpm -s kb qa ci evidence create --exclude-job "Flaky history" --output .kb/qa/ci/dossier.json --json
pnpm -s kb qa ci evidence update --workflow e2e-platform.yml --output .kb/qa/ci/evidence --json
pnpm -s kb qa ci overview show --input .kb/qa/ci/evidence --json

pnpm -s kb qa e2e flaky list --json
pnpm -s kb qa e2e flaky update --sync --ingest /tmp/flaky-reports --json
```

---

## REST API (`/v1/plugins/qa`)

| Method | Path | Permission | Description |
|--------|------|------------|-------------|
| `GET` | `/v1/plugins/qa/overview` | Tier-1 `access` | Release readiness verdict, module coverage matrix, and pending review strip |
| `GET` | `/v1/plugins/qa/cases` | Tier-1 `access` | Paginated product cases (`slice=all\|blockers\|outside-release`) or unmapped surfaces (`kind=unmapped`) |
| `GET` | `/v1/plugins/qa/cases/:caseId` | Tier-1 `access` | Full step matrix across required profiles and copyable agent brief |
| `GET` | `/v1/plugins/qa/runs` | Tier-1 `access` | Recent verification runs (`empty` / `insufficientHistory` / `compared`), failures/skips, and flaky specs |
| `GET` | `/v1/plugins/qa/proposals` | Tier-1 `access` | Pending and decided case-change proposals (reconciles pending `Activity Center` operator answers) |
| `GET` | `/v1/plugins/qa/proposals/:proposalId` | Tier-1 `access` | Single proposal detail and `qa-proposal` Activity reference target |
| `POST` | `/v1/plugins/qa/proposals` | `propose` (`developer`) | Create or update an idempotent case-change proposal and open a linked `operatorOnly: true` `Activity Center` request |
| `POST` | `/v1/plugins/qa/proposals/:proposalId/decide` | `decide` (`admin` + `browser-session`) | Accept (issuing `kb.qa-approval/v1`) or defer a proposal; rejects API tokens and CLI sessions |
| `GET` | `/v1/plugins/qa/attention` | Tier-1 `access` | Derived attention count for headless Studio navigation badges |
| `GET` | `/v1/plugins/qa/ci/overview` | Tier-1 `access` | Compact CI reliability findings from captured dossiers |

---

## Studio V2 (`/p/qa`)

Single-page Studio workspace (`1360px` canvas with auto-collapsed `50px` rail and headless `./Attention` subscription, localized in English and Russian):

- **Overview (`?tab=overview`)** — release verdict, 4-metric band (`Verified`, `Release blockers`, `Outside release`, `Unmapped surfaces`), pending review strip, and coverage by module.
- **Cases (`?tab=cases`)** — filterable case catalog, unmapped surfaces slice, and step-level inspector drawer.
- **Runs (`?tab=runs`)** — recent runs, failures & skipped specs, and flaky E2E flip-rate tracking.
- **Review (`?tab=review` & Studio `Activity → For you`)** — keyboard-navigable master-detail decision inbox with option cards (`Accept` / `Defer`), synchronized bidirectionally with Studio `Activity Center` (`For you` inbox via `qa-proposal` and `qa-case` `activityReferences`, emitting zero passive verification or flaky noise in the Activity feed).
- **Settings (`?view=settings`)** — narrow `840px` configuration surface connected to Host `/api/v1/plugins/settings` (`scope: "project"` for admins, `scope: "user"` for personal preferences).

---

## License

MIT
