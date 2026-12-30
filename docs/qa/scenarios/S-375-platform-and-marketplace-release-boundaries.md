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

- [ ] A clean release checkout with both the platform candidate workflow and
      the independent Marketplace release workflow available.
- [ ] A clean local install root and a test Marketplace source containing the
      default adapter packages declared by the platform release configuration.
- [ ] The fixture project has the `e2e-hello` Workflow fixture available when
      the Workflow component is selected for the first-use check.
- [ ] The test Marketplace source can report each resolved package's source,
      version, and integrity without exposing credentials.
- [ ] Platform packages target `https://registry.npmjs.org` (or an explicit
      mirror override such as `https://npm.kblabs.ru` for internal canary/RC
      runs). Official Marketplace adapters and product plugins publish and
      Ed25519-sign server-side through the KB Labs Marketplace Registry
      (`kind: "registry"`) independently of platform releases; historical
      sealed `sha512-<base64>` npm entries remain supported for backward
      compatibility and rollback.
- [ ] `OPENAI_API_KEY` is unset and no platform adapter bindings or options are
      supplied by the user.

## Steps

| # | Action | Expected |
|---|---|---|
| S-375.1 | Run the supported `pnpm kb release plan --flow platform --json`, build a platform candidate through `release-build-candidate.yml`, and plan/pack an official Marketplace batch through `release-marketplace-package.yml` (`operation: build-publish`, `dry_run: true`); inspect the uploaded artifact digests, manifests, and dependency graphs | The platform workflow produces `release-candidate-<candidateId>` with matching API SHA-256 and exact platform runtime inventory. Platform candidates never build, pack, publish, or promote Marketplace artifacts; they consume exact immutable Marketplace default pins (`id`, `package`, `version`, `source`, `sha256`, `integrity`). Marketplace adapter/plugin roots and Marketplace-only runtime dependencies are absent from the platform artifact graph; shared dependencies marked platform-owned remain there with exact identity. Independent Marketplace manifests verify against the configured allowlisted adapter roots and exactly eight official product plugins (`@kb-labs/mind`, `@kb-labs/agents`, `@kb-labs/commit`, `@kb-labs/release`, `@kb-labs/ops`, `@kb-labs/analytics`, `@kb-labs/workflow-studio`, and `@kb-labs/quality`); `@kb-labs/viewer`, `@kb-labs/steward`, Journey-only plugins, and fixtures are rejected. Plugin IDs, package versions, and `sha256-<base64>` SRI digests come from packed tarball bytes (matching server-side Ed25519 signing in the Marketplace Registry, `kind: "registry"`). Historical sealed `sha512-<base64>` npm entries remain readable for backward compatibility during migration and rollback. |
| S-375.2 | Install the platform candidate into a clean local root using the configured test Marketplace source, select the Workflow component, register the fixture project, then run `kb marketplace slots --json`, `kb-create doctor --platform-root "$PLATFORM_ROOT" --json`, and `kb workflow run --workflow-id=e2e-hello --json`; inspect the run and its default-storage record | The install provisions declared Marketplace defaults without asking for or writing user adapter bindings or options, and without requiring manual package installation. `kb marketplace slots` reports the declared default providers, including local healthy capabilities and separate missing-key status for OpenAI LLM and embeddings. The installed local host is running and reachable; doctor exits 0 and reports warning-severity missing-credential findings for both OpenAI capabilities. Neither the platform nor fixture project has user adapter configuration. `e2e-hello` succeeds using the default filesystem storage and writes its run record beneath `<KB_HOME>/state/<projectId>/storage/workflows/<runId>.json`. Marketplace provenance identifies each installed default package's source, exact version, and integrity. This case does not prescribe a physical installation location for Marketplace artifacts. |
| S-375.3 | In an isolated clean root, attempt the default install once with a test Marketplace source that does not contain one declared default adapter and once with a source that returns a modified artifact for a declared default; inspect the operation result, active platform pointer, receipt, Gateway registration, and running processes | Both attempts return a catalogued install failure identifying the unresolved or integrity-invalid Marketplace package and source. No candidate becomes active, no successful receipt or Gateway registration is written, and no host process is started. Any temporary staged state is removed or left unreachable as an inactive stage. The diagnostic and logs expose no Marketplace credential values. |
| S-375.4 | With a healthy active platform and Marketplace-installed defaults, attempt an update using a candidate whose requested Marketplace default is unavailable or fails integrity verification; inspect the active pointer, receipt, Marketplace provenance/lock, and host health afterward | Update fails before activation and preserves the prior active platform, receipt, Marketplace provenance/lock, and healthy host. The failed candidate is not reported as active, and no Marketplace credential values appear in diagnostics or logs. |
| S-375.5 | With default adapters installed, update to a newer compatible platform/default pin, record the resulting snapshot ID, then run `kb-create rollback --snapshot SNAPSHOT_ID --yes`; inspect the active platform receipt and `.kb/marketplace.lock`, then run the default-backed Workflow again | Rollback restores the target platform version, its sealed transitive runtime inventory, and its exact Marketplace adapter entries, including package/version, source provenance, artifact digest, and enabled state. The restored platform can use the default-backed Workflow without adapter setup; rollback does not leave the outgoing update's pins or runtime package overrides active. |
| S-375.6 | Against an isolated KB Labs Marketplace Registry, execute `release-marketplace-package.yml` (`build-publish` to `candidate`, then `promote` to `stable`, and `rollback`) for an allowlisted batch of official Marketplace packages; also attempt to republish the same version with different bytes, promote a prerelease version to `stable`, and publish an unauthorized third-party package under a reserved official identity | Official packages publish independently via `POST /api/v1/packages/publish` (multipart tarball + metadata) with server-side Ed25519 signing and `sha256-<base64>` SRI; no signing private key is present in GitHub workflows, artifacts, or logs. Within a Registry, `(canonical identity, exact version)` identifies one immutable tarball forever. Whole-batch preflight validates every package before publishing any package. Repeating publish with identical bytes is idempotent; a conflicting digest for an existing version, an unauthorized root, or a fixture package fails before moving any channel pointer. Channel transitions call `POST /api/v1/packages/:handle/:name/channels/:channel/promote` with `expectedRevision`; stale revisions fail closed with `CHANNEL_REVISION_CONFLICT`, and prerelease versions are rejected for `stable`. Rollback restores the previous channel mapping while retaining immutable versions. Platform-owned shared packages are verified and never republished by Marketplace delivery. Third-party packages remain installable without login, clearly marked `unsigned` / `untrusted`, with mandatory integrity verification and no official trust escalation. |
| S-375.7 | Using the sealed platform candidate and isolated Marketplace registry, inspect the installed adapter runtime dependency graph and exercise exact-pin conflicts on disposable install roots: preserve an unrelated existing user dependency, then try a conflicting required package pin, a package artifact from another platform generation, and an unpinned registry resolution | Every adapter runtime edge resolves to the exact package identity sealed in the selected platform bundle's runtime inventory or verified Marketplace closure. Required platform peers and Marketplace-owned peers materialize as exact providers while pnpm peer auto-install is disabled. Release preparation rejects a Marketplace source that cannot supply the exact provider for a required Marketplace-owned peer. A non-conflicting user dependency remains unchanged. A user dependency conflicting with a required pin, a package from another platform generation, and an unpinned registry resolution each fail before activation; no conflicting package is overwritten and no failed root reports a successful active receipt. |
| S-375.8 | Install defaults into a clean root while collecting the install command's structured lifecycle stream and observing proxy-aware outbound requests through a run-owned forwarding proxy; run adapter diagnostics and `e2e-hello` with `OPENAI_API_KEY` unset | The install stream reports `Render config` complete before the first `Start host` phase. At host start, the successful receipt and Marketplace lock already exist, contain the exact sealed defaults, and predate the host's recorded `startedAt`; the lock is written after Marketplace bootstrap succeeds. The observer records only proxy-mediated method, destination host, and port, blocks proxy-mediated OpenAI destinations, and separately observes requests to the test Marketplace registry, sealed Marketplace source, and local Gateway. It records no proxy-mediated OpenAI request through installation, startup, diagnostics, or the successful Workflow run. Direct sockets and transports that bypass the configured proxy are outside this case's evidence; no absolute egress claim is made. |
| S-375.9 | Repeat the clean install, startup, diagnostics, and successful `e2e-hello` run inside a supported OS or runner network-isolation boundary that captures and controls all process egress, including direct sockets and custom transports; keep `OPENAI_API_KEY` unset and distinguish the test Marketplace registry and local Gateway | The boundary proves no request reaches any OpenAI endpoint during installation, startup, diagnostics, or the successful Workflow run, independent of proxy configuration. It records enough destination evidence to distinguish the test Marketplace registry and local Gateway from OpenAI traffic; absence of credentials or use of the proxy alone is not treated as proof. |
| S-375.10 | Exercise independent Marketplace canary publication/promotion (`release-marketplace-package.yml` with `channel: canary`) and two consecutive platform canary runs (`release-build-candidate.yml` with `deliver_canary` enabled) referencing unchanged Marketplace default pins against isolated release targets. First reject Marketplace canary delivery, then publish a complete Marketplace canary and run the consecutive platform canaries | Failed Marketplace canary delivery preserves previous `canary` channel pointers for all Marketplace roots and does not modify platform `canary` dist-tags or `binaries-canary/channel.json`. Successful Marketplace canary builds assign unique per-package prerelease versions (`<base>-canary.<build>.g<shortsha>`) and advance only the `canary` channel pointer (never `stable`). Two consecutive platform canary releases with unchanged default selections produce zero Marketplace publications, identical default artifact digests, and independently verifiable installation receipts. The platform binary pointer advances only after referenced Marketplace defaults are verified available and platform `canary` dist-tags succeed. |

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
