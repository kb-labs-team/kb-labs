# @kb-labs/release

Governed release automation, conventional-commit changelogs, clean-install tarball verification, multi-track release trains, and rollback for single packages and monorepos.

## 1. What it solves

`@kb-labs/release` plans SemVer bumps from Git history, runs pre-release quality gates, verifies packed tarballs in an isolated throwaway consumer, generates changelogs, coordinates 4-track release trains, and publishes to npm or KB Labs Marketplace Registries with human approval gates. It operates in both `local` (Solo) and `secured` (Team/Enterprise) deployments.

## 2. Install & trust

`@kb-labs/release` is an **Official Marketplace Add-on** (not pre-installed in the Core 4 Default Bundle). Install it in 1 click from **Studio -> Marketplace** or via CLI. `PermissionDiffGate` and Registry signature/integrity checks require explicit approval for its declared `git`/`npm`/`pnpm`/`gh` shell and manifest write capabilities:

```bash
kb marketplace install @kb-labs/release --approve-permissions
kb marketplace info @kb-labs/release --json
```

Expected verification output:

```json
{
  "ok": true,
  "data": {
    "id": "@kb-labs/release",
    "schema": "kb.plugin/3",
    "enabled": true
  }
}
```

## 3. Configuration

Configure versioning strategy, pre-release checks, named delivery flows, and changelog rules under `plugins.release` (`configSection: "release"`) in `.kb/kb.config.jsonc` or in **Studio -> Releases -> Settings** (`/p/release/settings`):

```jsonc
{
  "plugins": {
    "release": {
      "bump": "auto",
      "versioningStrategy": "independent",
      "strict": true,
      "checks": [
        { "id": "lint", "command": "pnpm", "args": ["lint"], "blocking": true },
        { "id": "test", "command": "pnpm", "args": ["test"], "blocking": true },
        { "id": "pack", "builtin": "pack-static", "blocking": true }
      ],
      "publish": {
        "npm": true,
        "access": "public",
        "packageManager": "pnpm",
        "stableTag": "latest",
        "canaryTag": "canary"
      },
      "changelog": {
        "enabled": true,
        "format": "md",
        "level": "standard",
        "template": "technical",
        "locale": "en"
      },
      "rollback": {
        "enabled": true,
        "maxHistory": 10
      }
    }
  }
}
```

### API keys & environment variables

- **No API keys required** for planning, readiness validation, deterministic changelogs, check execution, train rehearsals, or prepare-only Git releases (`kb release plan`, `kb release validate`, `kb release checks run`, `kb release changelog show`, `kb release train dry run`, `kb release run --dry-run`, `kb release run --skip-publish`).
- Publishing and optional integrations use:

| Variable / Credential | Required | Purpose |
| :--- | :--- | :--- |
| `NPM_TOKEN` | For npm publishing (`release publish`, `release stable publish`, `release run` without `--dry-run` / `--skip-publish`) | Authenticates `npm publish` to the configured npm registry |
| `GITHUB_TOKEN` | Optional (CI dispatch & reliability sync) | Dispatches GitHub Actions release train workflows and syncs release run telemetry |
| `KB_REGISTRY_URL`, `KB_REGISTRY_TOKEN`, `KB_REGISTRY_SIGNING_KEY`, `KB_REGISTRY_AUTHOR_HANDLE` | Optional (Marketplace delivery) | Publishes signed plugin or adapter artifacts via `kb release artifact publish` |
| Bound `llm` adapter key (such as `OPENAI_API_KEY`) | Optional | Enhances changelogs only when `--template corporate-ai` or `--use-llm` is passed (falls back deterministically) |

## 4. Commands, MCP tools & Studio pages

### CLI commands

Run individual verification stages, full dry runs, or sealed 4-track release trains:

```bash
# Fast read-only environment preflight (branch, clean tree, registry reachability, drift)
kb release doctor --json

# Compute version bumps, validate readiness, and preview changelog
kb release plan --bump minor --json
kb release validate --fail-if-empty --json
kb release changelog show --format md --level standard

# Run configured pre-release checks and verify packed tarballs
kb release checks run --json
kb release build run --json
kb release pack validate --json
kb release clean install --tarball ./my-pkg-1.1.0.tgz --name @acme/my-pkg --json

# Rehearse or execute the release pipeline
kb release run --dry-run --json
kb release run --skip-publish --yes

# 4-track release train plan and zero-credential dry run
kb release train plan --channel canary --version 1.2.0-canary.1 --json
kb release train dry run --plan <train-id> --json
kb release train status --plan <train-id> --json

# Inspect release history, reliability metrics, or roll back from snapshot
kb release report show --json
kb release versions list --json
kb release reliability show --json
kb release rollback --json
```

`@kb-labs/release` also registers 3 workflow templates runnable through the Workflow Engine:

```bash
kb workflow run --workflow-id=plugin:@kb-labs/release/dry-run
kb workflow run --workflow-id=plugin:@kb-labs/release/full-release
kb workflow run --workflow-id=plugin:@kb-labs/release/hotfix
```

Expected verification output from `kb release plan --json`:

```json
{
  "ok": true,
  "data": {
    "channel": "stable"
  }
}
```

### Exposed MCP tools

- **Gateway MCP tools (`kb-labs-release__<command_path>`):** `kb-labs-release__release_doctor`, `kb-labs-release__release_plan`, `kb-labs-release__release_validate`, `kb-labs-release__release_checks_run`, `kb-labs-release__release_changelog_show`, `kb-labs-release__release_pack_validate`, `kb-labs-release__release_clean_install`, `kb-labs-release__release_run`, `kb-labs-release__release_status`, `kb-labs-release__release_report_show`, `kb-labs-release__release_rollback`, `kb-labs-release__release_train_plan`, `kb-labs-release__release_train_dry_run`, `kb-labs-release__release_train_status`, `kb-labs-release__release_train_run`, `kb-labs-release__release_versions_list`, and `kb-labs-release__release_reliability_show`.
- **Approval-bound train tools:** Read/rehearsal tools (`release_train_plan`, `release_train_changelog`, `release_train_dry_run`, `release_train_status`) require zero credentials; mutating tools (`release_train_run`, `release_train_resume`, `release_train_rollback`) reject credential fields and require a human approval digest matching `{ planSha256, commit, channel, versions }`.

### Studio pages & REST surface

Mounted under **Delivery -> Releases** in Studio and `/v1/plugins/release` over REST:

| Surface | Route / Identifier | Purpose |
| :--- | :--- | :--- |
| Releases & Prepare | `/p/release`, `/p/release/prepare` | Checklist, Git timeline, guided release preparation, and changelog editor |
| Versions & Reliability | `/p/release/versions`, `/p/release/reliability` | Published versions, channel pointers, smoke/promotions, and CFR metrics |
| Settings | `/p/release/settings` | Visual editor for flows, checks, targets, and changelog templates |
| Domain events | `release.promoted`, `release.rolled_back`, `release.published` | Durable events emitted for downstream workflow triggers |

## 5. Permissions & security

| Capability | Declared scope | Purpose |
| :--- | :--- | :--- |
| Filesystem (`readWrite`) | `.kb/release/**`, `**/package.json`, `pnpm-workspace.yaml`, `**/*.{yml,yaml}`, `**/CHANGELOG.md` | Version bumps, changelogs, plans, reports, and rollback snapshots (`*.key`, `*.secret`, `node_modules` denied) |
| Shell & Env | `bash`, `git`, `gh`, `npm`, `npx`, `pnpm`; `NPM_TOKEN`, `GITHUB_TOKEN`, `GIT_*`, `SSH_*`, `KB_RELEASE_*`, `KB_REGISTRY_*` | Pre-release checks, tarball verification, Git tags, and registry publishing |
| Network & Platform | `fetch: ["*"]`; `storage`, `cache` (`release:`), `llm`, `analytics`, `activity`, `documentDatabase`, `events` | Dist-tag verification, plan caching, version ledger, and domain events |
| Quotas | `1800000 ms` (30 min), `6144 MB` RAM, `300000 ms` CPU | Full-monorepo builds and clean-install verification |

In `secured` mode, callers require `plugin:@kb-labs/release:access` (`viewer` for read-only status/changelogs; `developer` and `project-admin` for release planning/execution). Workflow templates `full-release` and `hotfix` pause at `builtin:approval` gates for `browser-operator` sign-off before publishing.

## 6. Troubleshooting

| Error code | Cause | Fix |
| :--- | :--- | :--- |
| `500 KB_RELEASE_TREE_DIRTY` | Working tree has uncommitted changes before starting a release | Commit or stash local changes, then verify readiness with `kb release doctor --json` |
| `500 KB_RELEASE_BRANCH_NOT_MASTER` | Release started from a non-release branch | Switch to your configured release branch (or pass `--branch <name>` to `kb release doctor`) and retry |
| `500 KB_RELEASE_TOKEN_MISSING` | Missing `NPM_TOKEN`, registry token, or `gh` auth during publish or promotion | Export `NPM_TOKEN` / run `gh auth login`, or rehearse without credentials using `kb release run --dry-run` or `--skip-publish` |
| `500 KB_RELEASE_CHECK_FAILED` | One or more configured pre-release checks exited non-zero | Inspect `.kb/release/report.json` with `kb release report show --json`, fix the failing package, and rerun `kb release checks run` |
| `400 KB_RELEASE_CANDIDATE_POLICY_REJECTED` | Attempted to deliver an ungated or canary candidate to a `public` target | Ensure the candidate passed its release-case gate on the `stable` channel, or target a `test` registry first |
| `409 KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED` | Install or update expands shell/filesystem/env permissions | Review the permission diff and run `kb marketplace install @kb-labs/release --approve-permissions` |

Full guide and workflow reference: [Release Automation](https://docs.kblabs.ru/en/use/release-automation) · [KB Labs Docs](https://docs.kblabs.ru)
