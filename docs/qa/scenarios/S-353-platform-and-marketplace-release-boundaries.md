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
- [ ] The fixture project has the `e2e-hello` Workflow fixture available when
      the Workflow component is selected for the first-use check.
- [ ] The test Marketplace source can report each resolved package's source,
      version, and integrity without exposing credentials.
- [ ] The KB Labs npm registry is reachable; its external-package uplink resolves
      packages from npmjs while `@kb-labs/*` packages resolve from KB Labs.
- [ ] `OPENAI_API_KEY` is unset and no platform adapter bindings or options are
      supplied by the user.

## Steps

| # | Action | Expected |
|---|---|---|
| S-353.1 | Run the supported `pnpm kb release plan --flow platform --json`, then build a platform candidate through `release-build-candidate.yml`; inspect its same-run `release-candidate-<candidateId>` and `marketplace-candidate-<candidateId>` artifacts plus the sealed platform release index | The platform plan and candidate contain platform core, services, release binaries, and shared runtime packages required by those platform packages. The selected platform bundle seals an exact inventory of its transitive runtime package closure, including each package's version, tarball URL, SHA-256, and integrity. Marketplace adapter/plugin package roots, including `@kb-labs/commit`, and packages used only by those extension artifacts are absent from the platform candidate and sealed platform package graph. Shared packages required by the platform remain in the candidate even when extensions also depend on them. The Marketplace candidate separately contains the configured adapter and product plugin roots plus their verified internal runtime closure. Plugin IDs, package versions, and digests come from the staged plugin tarballs. The first Marketplace plugin set is `@kb-labs/mind`, `@kb-labs/agents`, `@kb-labs/review`, `@kb-labs/commit`, `@kb-labs/release`, `@kb-labs/quality`, and `@kb-labs/steward`; Journey-only plugins and fixtures are absent. Candidate package metadata and publish targets use `https://npm.kblabs.ru`; external packages resolve through its npmjs uplink. The verified release index records each platform's exact adapter membership separately from its Marketplace defaults; each membership row identifies adapter ID, package, exact version, and SHA-256, and every default pin references a member row. Optional adapters remain selectable only for platform versions that list their exact row. Carried history preserves each platform's own membership and pins, so an adapter that is optional in the current platform is not confused with an identically versioned adapter pinned by an older platform. Candidate verification fails closed if an adapter/plugin root or extension-only artifact is added to the platform package listing, while accepting required shared platform dependencies. |
| S-353.2 | Install the platform candidate into the clean local root using the configured test Marketplace source, select the Workflow component, register the fixture project, then run `kb adapter list --json`, `kb-create doctor --platform-root "$PLATFORM_ROOT" --json`, and `kb workflow run --workflow-id=e2e-hello --json`; inspect the run and its default-storage record | Installation automatically provisions the declared default adapter packages from Marketplace before host startup, without prompting for adapter bindings, adapter options, or manual package installation. Each Marketplace adapter's runtime dependency edges resolve to the exact package identities in the selected platform bundle's sealed runtime inventory or to its verified Marketplace closure; required platform peer packages are materialized from those exact pins despite disabled pnpm peer auto-install. A user dependency is preserved; if it conflicts with a required pin, installation fails before activation rather than replacing it. A package from another platform generation or an unpinned registry resolution is rejected before activation. The installation provenance identifies each resolved default package's source, version, and integrity. `kb adapter list` reports the declared providers for storage, document and KV storage, analytics, event bus/cache, logger/log reader, vector store, LLM, and embeddings; locally served capabilities are healthy without external services. The `e2e-hello` run succeeds using the default filesystem storage and writes its run record beneath `<KB_HOME>/state/<projectId>/storage/workflows/<runId>.json`, with no adapter config added to the platform or project. Doctor exits 0 with the host running and reachable. Missing `OPENAI_API_KEY` is a warning for LLM and embeddings and does not block install or startup; no OpenAI request is sent during installation, and requests that require those external providers are not claimed to work without a user-supplied key. Provider bindings, options, and replacement remain user-directed choices. Marketplace-owned adapter package artifacts remain outside the platform candidate; shared packages needed by platform runtime may remain in the platform package graph. This case does not prescribe a physical installation location for Marketplace artifacts. |
| S-353.3 | In an isolated clean root, attempt the default install once with a test Marketplace source that does not contain one declared default adapter and once with a source that returns a modified artifact for a declared default; inspect the operation result, active platform pointer, receipt, Gateway registration, and running processes | Both attempts return a catalogued install failure identifying the unresolved or integrity-invalid Marketplace package and source. No candidate becomes active, no successful receipt or Gateway registration is written, and no host process is started. Any temporary staged state is removed or left unreachable as an inactive stage. The diagnostic and logs expose no Marketplace credential values. |
| S-353.4 | With a healthy active platform and Marketplace-installed defaults, attempt an update using a candidate whose requested Marketplace default is unavailable or fails integrity verification; inspect the active pointer, receipt, Marketplace provenance/lock, and host health afterward | Update fails before activation and preserves the prior active platform, receipt, Marketplace provenance/lock, and healthy host. The failed candidate is not reported as active, and no Marketplace credential values appear in diagnostics or logs. |
| S-353.5 | With default adapters installed, update to a newer compatible platform/default pin, record the resulting snapshot ID, then run `kb-create rollback --snapshot SNAPSHOT_ID --yes`; inspect the active platform receipt and `.kb/marketplace.lock`, then run the default-backed Workflow again | Rollback restores the target platform version, its sealed transitive runtime inventory, and its exact Marketplace adapter entries, including package/version, source provenance, artifact digest, and enabled state. The restored platform can use the default-backed Workflow without adapter setup; rollback does not leave the outgoing update's pins or runtime package overrides active. |
| S-353.6 | In an isolated test registry, deliver the verified Marketplace candidate, then run the approved `release-promote` transition for `stable`; inspect candidate bytes and the `latest` dist-tags for Marketplace roots and platform packages | The isolated test substitutes its registry for remote writes; the production stable target resolves to `https://npm.kblabs.ru`. Delivery publishes only the exact candidate package set, including the seven configured product plugins, with versions and SHA-256/SRI proven by candidate tarballs. Platform-owned shared packages are verified in the target registry and are not republished by Marketplace delivery. Delivery first preflights every package's exact bytes against all existing registry versions, before publishing any package. Repeating delivery with identical bytes is idempotent; a known existing version with different bytes, a missing owned package, or an extra staged fixture package blocks delivery before the candidate dist-tag is moved. Delivery uses only a candidate-* dist-tag. After green candidate smoke and approval, the existing promotion flow verifies same-candidate Marketplace registry bytes and moves `latest` to the exact versions for all configured adapter and product plugin roots, alongside the platform package tags; helper dependencies are not root tags. External package requests continue through the KB Labs registry's npmjs uplink. npm publishes packages one at a time, so a concurrent registry write can interrupt candidate delivery after earlier packages were published; no atomicity is claimed, and stable/latest is not advanced by candidate delivery. |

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
