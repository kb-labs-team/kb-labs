---
id: S-375
title: Platform and Marketplace releases stay separate
persona: platform-release-engineer
area: release
priority: P0
status: active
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
- [ ] The public npm registry (`https://registry.npmjs.org`) is reachable for platform and adapter packages (or an explicit mirror override such as `https://npm.kblabs.ru` is configured for internal canary/RC runs). Official plugins target the KB Labs Marketplace Registry (`kind: "registry"`), not raw npm.
- [ ] `OPENAI_API_KEY` is unset and no platform adapter bindings or options are
      supplied by the user.

## Steps

| # | Action | Expected |
|---|---|---|
| S-375.1 | Run the supported `pnpm kb release plan --flow platform --json`, build a candidate through `release-build-candidate.yml`, then download the just-uploaded `release-candidate-<candidateId>` and `marketplace-candidate-<candidateId>` artifacts from that workflow run and inspect their API digests and contents | The artifact API returns exactly one artifact for each expected name in the current workflow run, and each API SHA-256 matches the digest emitted by its upload step. Platform bundle provenance and Marketplace release manifest bind to the same candidate ID, commit, run ID, and platform version. The verified plan package set matches the platform bundle npm manifest; the sealed index platform runtime inventory matches exact package versions, tarball URLs, SHA-256, and integrity, and every Marketplace default references the selected platform's exact adapter membership. Marketplace adapter/plugin roots and Marketplace-only runtime dependencies are absent from the platform artifact graph; shared dependencies marked platform-owned remain there with exact identity. Marketplace tarballs and manifest verify against the configured adapter roots and exactly eight official product plugins (`@kb-labs/mind`, `@kb-labs/agents`, `@kb-labs/review`, `@kb-labs/commit`, `@kb-labs/release`, `@kb-labs/ops`, `@kb-labs/analytics`, and `@kb-labs/viewer`); `@kb-labs/quality`, `@kb-labs/steward`, Journey-only plugins, and fixtures are absent. Plugin IDs, package versions, and digests come from staged tarball bytes. Default platform and adapter candidate metadata and publish targets use `https://registry.npmjs.org` (internal RC/canary mirrors such as `https://npm.kblabs.ru` require an explicit override); official plugins distribute through the KB Labs Marketplace Registry (`kind: "registry"`), not raw npm. |
| S-375.2 | Install the platform candidate into a clean local root using the configured test Marketplace source, select the Workflow component, register the fixture project, then run `kb adapter list --json`, `kb-create doctor --platform-root "$PLATFORM_ROOT" --json`, and `kb workflow run --workflow-id=e2e-hello --json`; inspect the run and its default-storage record | The install provisions declared Marketplace defaults without asking for or writing user adapter bindings or options, and without requiring manual package installation. `kb adapter list` reports the declared default providers, including local healthy capabilities and separate missing-key status for OpenAI LLM and embeddings. The installed local host is running and reachable; doctor exits 0 and reports warning-severity missing-credential findings for both OpenAI capabilities. Neither the platform nor fixture project has user adapter configuration. `e2e-hello` succeeds using the default filesystem storage and writes its run record beneath `<KB_HOME>/state/<projectId>/storage/workflows/<runId>.json`. Marketplace provenance identifies each installed default package's source, exact version, and integrity. This case does not prescribe a physical installation location for Marketplace artifacts. |
| S-375.3 | In an isolated clean root, attempt the default install once with a test Marketplace source that does not contain one declared default adapter and once with a source that returns a modified artifact for a declared default; inspect the operation result, active platform pointer, receipt, Gateway registration, and running processes | Both attempts return a catalogued install failure identifying the unresolved or integrity-invalid Marketplace package and source. No candidate becomes active, no successful receipt or Gateway registration is written, and no host process is started. Any temporary staged state is removed or left unreachable as an inactive stage. The diagnostic and logs expose no Marketplace credential values. |
| S-375.4 | With a healthy active platform and Marketplace-installed defaults, attempt an update using a candidate whose requested Marketplace default is unavailable or fails integrity verification; inspect the active pointer, receipt, Marketplace provenance/lock, and host health afterward | Update fails before activation and preserves the prior active platform, receipt, Marketplace provenance/lock, and healthy host. The failed candidate is not reported as active, and no Marketplace credential values appear in diagnostics or logs. |
| S-375.5 | With default adapters installed, update to a newer compatible platform/default pin, record the resulting snapshot ID, then run `kb-create rollback --snapshot SNAPSHOT_ID --yes`; inspect the active platform receipt and `.kb/marketplace.lock`, then run the default-backed Workflow again | Rollback restores the target platform version, its sealed transitive runtime inventory, and its exact Marketplace adapter entries, including package/version, source provenance, artifact digest, and enabled state. The restored platform can use the default-backed Workflow without adapter setup; rollback does not leave the outgoing update's pins or runtime package overrides active. |
| S-375.6 | In an isolated test registry, deliver the verified Marketplace candidate, then run the approved `release-promote` transition for `stable`; inspect candidate bytes and the `latest` dist-tags for Marketplace roots and platform packages | The isolated test substitutes its registry for remote writes; the production stable target resolves to `https://registry.npmjs.org` (while internal canary/RC mirrors use explicit overrides such as `https://npm.kblabs.ru`). Delivery publishes only the exact candidate package set, including the eight configured official product plugins, with versions and SHA-256/SRI proven by candidate tarballs. Platform-owned shared packages are verified in the target registry and are not republished by Marketplace delivery. Delivery first preflights every package's exact bytes against all existing registry versions, before publishing any package. Repeating delivery with identical bytes is idempotent; a known existing version with different bytes, a missing owned package, or an extra staged fixture package blocks delivery before the candidate dist-tag is moved. Delivery uses only a candidate-* dist-tag. After green candidate smoke and approval, the existing promotion flow verifies same-candidate Marketplace registry bytes and moves `latest` to the exact versions for all configured adapter and product plugin roots, alongside the platform package tags; helper dependencies are not root tags. Official plugins target KB Labs Marketplace Registry distribution (`kind: "registry"`), not raw npm. npm publishes packages one at a time, so a concurrent registry write can interrupt candidate delivery after earlier packages were published; no atomicity is claimed, and stable/latest is not advanced by candidate delivery. |
| S-375.7 | Using the sealed platform candidate and isolated Marketplace registry, inspect the installed adapter runtime dependency graph and exercise exact-pin conflicts on disposable install roots: preserve an unrelated existing user dependency, then try a conflicting required package pin, a package artifact from another platform generation, and an unpinned registry resolution | Every adapter runtime edge resolves to the exact package identity sealed in the selected platform bundle's runtime inventory or verified Marketplace closure. Required platform peers and Marketplace-owned peers materialize as exact providers while pnpm peer auto-install is disabled. Release preparation rejects a Marketplace source that cannot supply the exact provider for a required Marketplace-owned peer. A non-conflicting user dependency remains unchanged. A user dependency conflicting with a required pin, a package from another platform generation, and an unpinned registry resolution each fail before activation; no conflicting package is overwritten and no failed root reports a successful active receipt. |
| S-375.8 | Install defaults into a clean root while collecting the install command's structured lifecycle stream and observing proxy-aware outbound requests through a run-owned forwarding proxy; run adapter diagnostics and `e2e-hello` with `OPENAI_API_KEY` unset | The install stream reports `Render config` complete before the first `Start host` phase. At host start, the successful receipt and Marketplace lock already exist, contain the exact sealed defaults, and predate the host's recorded `startedAt`; the lock is written after Marketplace bootstrap succeeds. The observer records only proxy-mediated method, destination host, and port, blocks proxy-mediated OpenAI destinations, and separately observes requests to the test Marketplace registry, sealed Marketplace source, and local Gateway. It records no proxy-mediated OpenAI request through installation, startup, diagnostics, or the successful Workflow run. Direct sockets and transports that bypass the configured proxy are outside this case's evidence; no absolute egress claim is made. |
| S-375.9 | Repeat the clean install, startup, diagnostics, and successful `e2e-hello` run inside a supported OS or runner network-isolation boundary that captures and controls all process egress, including direct sockets and custom transports; keep `OPENAI_API_KEY` unset and distinguish the test Marketplace registry and local Gateway | The boundary proves no request reaches any OpenAI endpoint during installation, startup, diagnostics, or the successful Workflow run, independent of proxy configuration. It records enough destination evidence to distinguish the test Marketplace registry and local Gateway from OpenAI traffic; absence of credentials or use of the proxy alone is not treated as proof. |
| S-375.10 | Exercise `release-build-candidate.yml` with `deliver_canary` enabled against isolated release targets. First reject Marketplace delivery after the platform candidate is published, then deliver a complete candidate and inspect the registry and `binaries-canary/channel.json` | The failed delivery preserves the previous `canary` dist-tags for all platform packages and Marketplace roots, and the previous binary pointer. On success, platform and Marketplace bytes are published under the candidate tag and verified before the `canary` dist-tags move. The binary pointer advances only after the registry tag transition succeeds. |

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
