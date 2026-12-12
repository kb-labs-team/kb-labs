---
id: S-353
title: Platform and Marketplace releases stay separate
persona: platform-release-engineer
area: release
priority: P0
status: planned
release: true
modes: [local]
surfaces: [cli]
---

## Goal

Release platform core packages separately from Marketplace-owned adapters and
plugins, while a clean local install automatically provisions its standard
adapter defaults without user bindings or external credentials.

## Prerequisites

- [ ] A clean release checkout with the platform candidate workflow available.
- [ ] A clean local install root and a test Marketplace source containing the
      default adapter packages declared by the platform release configuration.
- [ ] The test Marketplace source can report each resolved package's source,
      version, and integrity without exposing credentials.
- [ ] `OPENAI_API_KEY` is unset and no platform adapter bindings or options are
      supplied by the user.

## Steps

| # | Action | Expected |
|---|---|---|
| S-353.1 | Run `pnpm kb release plan --flow platform --json`, then `pnpm kb release artifact create --flow platform`; inspect the candidate package artifact listing and sealed release index | The platform plan and candidate contain platform core, services, release binaries, and shared runtime packages required by those platform packages. Marketplace adapter/plugin package roots, including `@kb-labs/commit`, and packages used only by those extension artifacts are absent from the platform candidate and sealed platform package graph. Shared packages required by the platform remain in the candidate even when extensions also depend on them. Candidate verification fails closed if an adapter/plugin root or extension-only artifact is added to the platform package listing, while accepting required shared platform dependencies. The candidate still supports Marketplace installation of the declared default adapter packages. Journey-only fixtures are absent from production package artifacts. |
| S-353.2 | Install the platform candidate into the clean local root using the configured test Marketplace source, select the CLI-only profile, register the fixture project, then run `kb adapter list --json` and `kb-create doctor --platform-root "$PLATFORM_ROOT" --json`; inspect the Marketplace installation provenance | Installation automatically provisions the declared default adapter packages from Marketplace before host startup, without prompting for adapter bindings, adapter options, or manual package installation. The installation provenance identifies each resolved default package's source, version, and integrity. `kb adapter list` reports the declared providers for storage, document and KV storage, analytics, event bus/cache, logger/log reader, vector store, LLM, and embeddings; locally served capabilities are healthy without external services. Doctor exits 0 with the host running and reachable. Missing `OPENAI_API_KEY` is a warning for LLM and embeddings and does not block install or startup; no OpenAI request is sent during installation. Marketplace-owned adapter package artifacts remain outside the platform candidate; shared packages needed by platform runtime may remain in the platform package graph. This case does not prescribe a physical installation location for Marketplace artifacts. |

## Pass criteria

The platform candidate and Marketplace packages have separate artifact
boundaries. Default adapters are available after a clean install through
Marketplace provenance, while the platform core remains installable without
user-written adapter configuration or external credentials. Package versions
and index representation are verified from candidate evidence and are not
inferred from this case.

## Dependencies

- [PC-001](PC-001-clean-install.md) covers installation from a released sealed
  platform index and Marketplace plugin resolution.
- [S-054](S-054-built-in-default-adapters.md) covers provider behavior and
  persistence beyond the Release 1 default-install gate.
- [S-348](S-348-local-install-and-component-selection.md) covers the clean
  local install profile and missing-credential warnings.
- [S-350](S-350-local-commit-plugin-first-use.md) covers installing and using
  Commit as a separate Marketplace plugin.
