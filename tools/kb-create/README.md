# kb-create — deterministic launcher

**Status:** the only launcher implementation. The previous installer, its
state, command dispatcher and compatibility paths have been removed. The
implementation packages remain under `v2/` temporarily to preserve a clear
Go import boundary; the public binary is `tools/kb-create/kb-create`.

## Implemented vertical slice

The V2 boundary is executable and covered by an offline journey test:

- `catalog/` is the deliberately small immutable release index used before
  installation. It resolves the platform bundle, declared compatibility and
  capability providers without scanning an installation.
- `resolve/` emits the immutable `ResolvedInstallPlan` and fails on missing or
  ambiguous providers instead of selecting one by iteration order.
- `render/` projects that plan into the generated runtime config
  `kb.config.jsonc` (including the host's own `host` section), with atomic
  writes. There is no service-manager file: the platform runs as one host
  process.
- `verify/` checks the generated config and the plan's host declaration before
  a receipt is committed; a trial run of the host (`host.Prober`) proves that it
  really starts.
- `v2/artifacts/`, `v2/runtime/`, `v2/receipt/`, `v2/doctor/` and
  `v2/diagnostics/` establish
  exact artifact application, recovery, manifest-gap
  reporting and redacted dossiers for the public CLI.
- the root `kb-create` binary provides `plan`, `apply`, `update`, `uninstall`,
  explicit `rollback`, manifest-aware `doctor`, and `install`; all use V2
  contracts and emit one JSON envelope.

There is no legacy `install` path. `kb-create apply` is the only installation
operation; it accepts the same request whether it came from CI, an agent,
scenario, or the interactive install command.

`apply` and `update` require an immutable release index and request. Recovery
operations deliberately require only `--platform-root` (and a snapshot for
rollback), so they recover the verified V2 receipt rather than recalculating a
new plan. Raw package-manager transcript is private under
`$PLATFORM_ROOT/installer/logs/`; failed operations add a redacted dossier under
`$PLATFORM_ROOT/installer/diagnostics/`.

CI and agents may pass the request file unchanged, or use direct flags such
as `--platform-root`, `--platform-version`/`--platform-channel`,
`--sdk-version`, `--plugins id@version,...`, `--adapters id@version,...`,
`--service-profile`, `--policy`, and `--offline`. Both forms normalize into
the same `InstallRequest` before resolution; flags never build a separate
shell-level install sequence.

For a human, run `kb-create install`. The platform supports exactly one Node.js
major, the latest LTS major declared by the root `package.json` `engines.node`.
On a mismatch, the installer prints the exact command to switch to that major.
It uses the release index saved by `install.sh` and defaults the platform root
to `~/kb-platform`. It gathers scenario answers, resolves and displays the
plan, then applies that plan through the same engine used by CI. Local access
is the default; secured access remains available in the scenario. After
installation, run `cd ~/any-project && kb commit`.

## Scenarios

`scenario/` is the reusable journey layer. A V2 scenario declares only
product axes (profile/plugins/adapters), validated fields, and either a
manifest requirement ID or a provider capability. It has no shell actions,
package specs, arbitrary file writes, or `devservices.yaml` patches.

Use `--scenario <id> --scenario-answers '{"field":"value"}'` with direct
request flags. The scenario compiles into the same `InstallRequest`; resolver
accepts each value only when the selected platform/plugin/adapter manifest
declares that requirement and JSON Pointer. Secret fields become secret-store
references and cannot have a scenario default. The migrated built-ins are
`commit`, `custom`, `explore`, `plugin-author`, and `release`.

Release automation creates the index with
`go run ./v2/cmd/kb-create-release-index --input manifest-export.json
--manifest-root staging-root --output release-index.json` after generating the
binary manifest from the exact published checksums with
`node scripts/prepare-binary-manifest.mjs --checksums checksums.txt --repository OWNER/REPO --release-tag TAG --version VERSION --output binary-manifest.json`.
The version comes from the release plan and is recorded on each binary entry.
The common `@kb-labs/devkit/tsup/node` build hook emits each service and adapter
manifest as `dist/manifest.json`; release-index preparation reads only that
artifact and fails when a staged package declares a manifest but the artifact
is missing. The resulting index records the actual platform, SDK, and binary
versions and their explicit compatibility relations in the matrix, then seals
the canonical payload with a digest. `kb-create` verifies the digest and uses
the matrix as its compatibility gate.

For distribution, sign the exact bytes of the final `release-index.json`
with Ed25519, including any trailing newline. Publish the standard-base64
encoding of the 64-byte signature as `release-index.json.sig` beside the
index. The installer saves both files. The launcher checks the signature
before using the cached index or accepting a network refresh.

Obtain the standard-base64 encoding of the raw 32-byte public key independently
from the release owner. For an unpinned launcher, save it in
`$HOME/.config/kb-create/release-index.pub` and set it for each invocation.

```sh
export KB_CREATE_RELEASE_INDEX_PUBLIC_KEY="$(cat "$HOME/.config/kb-create/release-index.pub")"
kb-create plan --platform-root "$HOME/kb-platform" --json
```

A build pin (`-X github.com/kb-labs/create/v2/catalog.pinnedReleaseIndexKey=...`)
takes precedence over the environment. Without either key, cached and remote
indexes are refused. An explicit local `--index` can still be used for
unpublished builds when no key is set. With a key, it also requires a
matching `.sig` file.

Release delivery can set the `RELEASE_INDEX_SIGNING_KEY` GitHub Actions secret
to the standard-base64 PKCS#8 DER encoding of an Ed25519 private key. The
workflow derives the raw public key, signs the exact index bytes, and compares
it with the optional `KB_CREATE_RELEASE_INDEX_PUBLIC_KEY` repository variable
when that variable is configured. Setting the variable requires a matching
signing secret. To pin a standalone launcher build, set
`KB_CREATE_RELEASE_INDEX_PUBLIC_KEY` in the build environment. The standalone
GoReleaser config and `make build` pass that value through the linker, while an
unset value keeps local builds usable without a signing key.

Secret input uses `--secret-env requirement.id=ENV_VAR`, so CI/agents pass a
reference to process environment rather than secret text through argv/JSON.
V2 stores secret values and bootstrap lifecycle facts together in
`.kb/v2/secret-state.json` (0600); generated config,
receipt, scenario state, logs, diagnostics and telemetry retain only the
manifest requirement or environment variable name. The launcher hands the
private store to the host process as its environment (see Host supervision).

The platform bundle can declare OS/architecture-specific launcher binaries;
V2 verifies their SHA-256 and installs them in `.kb/v2/bin`. Author and ops tools
(`kb-dev`, `kb-devkit`, `kb-env`, `kb-deploy`, `kb-monitor`) are not part of a
user installation: the release index never lists them and no launcher command
takes a `kb-dev` path.

## Host supervision and lifecycle (stage 4)

The platform runs as **one host process** (`kb-host`, ADR-0043) that the
launcher supervises. `kb-dev` is an author tool and is not used in the user
path: there is no `--kb-dev`, no `--net-offset` and no `devservices.yaml`.

`kb-create start | stop | status | restart` operate the host. Add `--json` for
the single JSON envelope (errors use the unified contract, codes `KB_HOST_*`);
without it the commands print short text. All take `--platform-root`.

- The host is declared by the release: every platform bundle in the sealed
  release index carries a `host` (`command`, `args`, `env`, `workingDir`,
  `healthUrl`, `readyTimeoutSeconds`, `stopGraceSeconds`, optional `recover`
  tool). The resolver copies it into the plan and the receipt; an index or a
  receipt without one is rejected (`KB_HOST_SPEC_INVALID`, reinstall). The
  launcher runs that command directly (`ProcessRunner`: own process group, pid
  file and log in the state home, health polling, SIGTERM then kill after the
  grace period). The host process gets the launcher's environment, then the
  platform's secrets (`.kb/v2/secret-state.json`, variable names only), then the
  spec's `env`.
- `start` spawns `kb-create supervise` detached. `supervise` (foreground; the
  future autostart entry) keeps the host and serves the control channel.
  `start --foreground` runs only the host in the current process.

To prepare a retained installed root from the current workspace candidate, run
`bash e2e/journey/prepare-isolated-installed-root.sh` from the repository root
with Docker Compose available. Candidate preparation uses the journey's
`verdaccio` service and persistent third-party package cache; it does not start
a standalone registry. The script stops the service on exit and retains its
cache volume.
The command prepares the candidate, plans against an explicitly selected free
Gateway URL in the 4500–9900 range, checks every planned service port before
installing, then runs doctor, a Gateway health request, and `kb-create stop`.
It prints the platform root, isolated HOME, Gateway URL, and exact stop and
cleanup commands. Run the printed cleanup command after using the root.
- State home: per user, `<KB_HOME>/launcher` (`KB_HOME`, default `~/.kb`, the
  same variable the TS side uses): `host.pid`, `host.log`, `supervisor.pid`,
  `supervisor.log`, `control.json`, `update-requests.json`, `operation.lock`.
  Tests point `KB_HOME` at a temporary directory.
- Control channel: loopback, random port, bearer token in `control.json`
  (0600). Endpoints `GET /v1/status`, `POST /v1/host/restart`,
  `POST /v1/update-request` (only records the request; consuming Studio's queue
  is later work). The protocol and its shared fixtures are documented in
  `core/platform/src/launcher-control/README.md`.

### Update, rollback, repair and uninstall run around the host

`update`, `rollback`, `doctor --fix` and `uninstall` take the per-user
`operation.lock`, stop the host (through its supervisor), swap the
installation and start the host again from the new receipt, with no manual
steps (`swap` package):

1. The host is stopped; whether it was running is remembered.
2. The operation runs under a snapshot. A failing swap restores the previous
   receipt, config and packages (`lifecycle.Mutate`), the previous host is
   restarted and the error is `KB_UPDATE_APPLY_FAILED`.
3. A host that was running is started from the new receipt. If it does not
   become healthy, the snapshot is restored, the previous version is started
   again and the error is `KB_UPDATE_HOST_NOT_HEALTHY` (the previous version is
   named in the message). If even the restore fails the error is
   `KB_INSTALL_ROLLBACK_FAILED` with the snapshot path.
4. A host that was stopped stays stopped, but the new host gets a trial run
   before the receipt is committed. `uninstall` leaves the host stopped.

`rollback` without `--snapshot` undoes the last update: the receipt records the
snapshot taken before it (`KB_UPDATE_NO_SNAPSHOT` when there is none). Failures
write a diagnostic dossier under `$PLATFORM_ROOT/installer/diagnostics/`.

Uninstall and rollback require explicit confirmation. A terminal prompts with
the affected platform scope; uninstall preserves project files. Non-interactive
and `--json` callers must pass `--yes`, for example:

```bash
kb-create uninstall --platform-root ./ci-platform --yes
```

### Doctor: installation and platform, and recovery

`doctor --platform-root <root>` answers two different questions and reports them
in separate sections of one envelope:

- `installation`: is what the launcher installed complete and runnable (receipt,
  generated config, host command, launcher state)? Fixed by `apply`, `rollback`
  or `doctor --fix`. The manifest requirement gaps stay in `findings`/`repair`.
- `platform`: is the running host healthy (process, health document with
  upstreams and adapters, sign-in readiness from `/health/auth`)? Fixed by
  `restart`, config, or `doctor --recover`.

`doctor --fix` applies only manifest-declared safe defaults and restarts the
host. `doctor --recover [--email --tenant --generate|--password-stdin --yes]`
recovers the administrator account (it replaces `kb auth reset-admin`): with the
host stopped (`KB_INSTALL_RECOVERY_HOST_RUNNING` otherwise) the launcher runs the
platform's own recovery tool, declared by the release as `host.recover`
(`kb-recover` of `@kb-labs/host-app`), in the host's environment and working
directory. The launcher validates none of the flags; a platform that ships no
recovery tool answers `KB_INSTALL_RECOVERY_UNAVAILABLE`.

Not yet: autostart installation, automatic restart of a crashed host, executing
Studio's queued update requests, project runtimes (rest, workflow) served by the
host (stage 3).

## Why this launcher

The previous launcher split installation ownership between separate command
paths and a scan of the final `node_modules` tree. This launcher makes one
promise: a user, CI job and agent ask for the same installation;
the launcher resolves the same compatible artifacts, applies the same action
DAG, renders the same service graph, and either verifies it or fails with an
actionable recovery path.

## Non-goals

- Do not import or wrap `internal/engine`, legacy manifests, legacy receipts or
  legacy package-manager code. V2 owns application, recovery and artifact
  boundaries directly.
- Do not retain a compatibility installation path or recover legacy state.
- Do not make network E2E the primary correctness proof. Most V2 coverage
  runs against deterministic offline artifact fixtures; real npm is reserved
  for candidate smoke.

## Target architecture

```mermaid
flowchart TD
  A["Wizard / CI flags / agent protocol / scenario"] --> B["InstallRequest"]
  B --> C["Compatibility matrix + resolver"]
  C --> D["ResolvedInstallPlan"]
  D --> E["V2 runtime: apply, journal, rollback"]
  E --> F["InstallReceipt + immutable snapshot"]
  F --> G["Render config + service graph"]
  G --> H["Verify config + host declaration, trial-run the host"]
  H --> I["Success or shared clikit result + diagnostic bundle"]
  F --> J["doctor --fix / update / uninstall / rollback (around the host)"]
```

### One ownership rule

`ResolvedInstallPlan` owns requested platform/SDK/plugins/adapters, exact
artifact versions, config patches, provider bindings, binaries, the platform's
service graph and the host that runs it.
The generated runtime configuration is a rendered output. A package scan
validates declared artifacts; it must never decide which services the user
received merely because a transitive dependency exposes a manifest.

The required post-condition is that the receipt's host starts and answers its
health check; the launcher proves it with a trial run before committing a
receipt and with the real restart after an update.

For the current product horizon, core and official services are one platform
bundle. A selected platform version owns their exact packages, default
profiles and service graph. Services are therefore not independently resolved
versions. An explicit, platform-bundle companion set is the only permitted
exception to a direct user selection.

## Public operation model

All transports compile to the same request and invoke the same operations:

```text
plan → apply → receipt → verify
update → snapshot → apply → verify | rollback
uninstall → snapshot → apply → verify
doctor --fix → safe recovery → verify
```

`InstallRequest` supports the same first-class axes everywhere:

- platform exact version or channel: `stable`, `canary`, `experimental`;
- SDK exact version or channel, constrained by the selected platform;
- platform-owned service profile, plugins, independently versioned adapters
  and explicit provider preferences;
- explicit project/platform roots;
- artifact source: online registry or offline fixture;
- scenario ID for a reusable user journey.

Wizard selects valid options from the resolver. CI and agents can submit the
request directly in flags or JSON. Neither may reconstruct a shell sequence.

## Compatibility matrix and resolver

The matrix is evaluated before every network or filesystem side effect. It
answers which combinations of platform/SDK/channel/plugins/adapters/binaries
are valid and yields exact artifacts plus the platform-owned service dependency
graph.
Core and official services ship with the selected platform release; a missing
or inconsistent service manifest is a platform candidate defect, not a
user-resolvable version choice. Invalid requests fail fast with the same error
contract as runtime failures.

Plugins and adapters remain independently versioned. Their manifests
progressively declare supported platform and SDK ranges. Adapters additionally
declare provided capabilities; plugins/services declare required capabilities.
The resolver selects exactly one compatible provider per required capability,
honours explicit provider preferences, and rejects a missing or ambiguous
binding before installation. It may select an unpinned compatible plugin or
adapter version, but it never silently changes an explicit pin:

| Policy | Behaviour |
|---|---|
| `strict` (default for CI/agents) | Platform/SDK selections need an exact relation in the sealed matrix; component constraints must exactly name the selected version. |
| `compatible` (wizard default) | Exact relations or declared semver ranges may admit the selected version; pins are never changed silently. |
Updates recheck every plugin and adapter from the active receipt before writing
a snapshot or changing installed files. Incompatible updates return
`KB_UPDATE_INCOMPATIBLE` with the blocking component and range. A lower semantic
version is refused with `KB_UPDATE_DOWNGRADE_REFUSED`; use `kb-create rollback`
to return to a prior release.

Compatibility ranges accept exact full `major.minor.patch` SemVer versions,
`*`, `^`, `~`, comparison operators, whitespace-conjoined comparisons, and
`||` alternatives. Prereleases participate in SemVer precedence without npm's
prerelease exclusion rule. Partial versions, embedded wildcards, hyphen ranges
and comma-separated comparators are rejected at seal time. Numeric version and
prerelease identifiers must fit an unsigned 64-bit integer. No intersecting range produces
`KB_INSTALL_INCOMPATIBLE_COMPONENTS` before download or config writes. A missing capability produces
`KB_INSTALL_PROVIDER_UNRESOLVED`; a competing explicit binding produces
`KB_INSTALL_PROVIDER_AMBIGUOUS`. Each error names the selected versions or
providers, the manifest constraint that rejected them and safe alternatives.
A plugin or adapter without a range supplies no component-specific constraint;
the resolver cannot infer compatibility from the absent field. Release authors
must publish explicit ranges before claiming cross-version compatibility.

To plan against canary, pass the channel and the wizard-compatible policy:

```sh
kb-create plan --platform-channel canary --policy compatible --index release-index.json --input request.json --json
```

The receipt records the resolved channel and exact platform version. Use
`kb-create rollback --yes --json` to return to a saved release; `update` refuses
a lower semantic version.

The resolver also validates graph completeness before `apply`: required
providers, ports, dependency targets, offline artifacts and mandatory service
metadata must all resolve. No command may claim success with an incomplete
default configuration.

The technical source of truth for configuration variables and service metadata
remains the manifests shipped by platform components, plugins and adapters.
V2 does not turn interactive install into a universal manifest-variable form. The
install chooses product-level axes and profiles; after verified artifacts are
available, manifest-derived required input either receives a safe default or
returns structured `KB_INSTALL_INPUT_REQUIRED` with a human hint and machine
schema. CI/agents supply those values in `InstallRequest` and resume the same
receipt/journal without recomputing a different flow.

### Doctor is manifest-aware configuration diagnosis

`doctor` loads the active receipt, resolves the installed package manifests
for every selected platform component, plugin and adapter, and compares their
declared requirements with the effective generated configuration. It reports
missing values, invalid values, unresolved capabilities and stale bindings as
structured findings — never by treating an absent default as a later runtime
failure.

For each finding it records the manifest owner, config path/key, whether the
value is secret, expected schema/constraint, safe current-state summary and a
recovery action. Secret values are never printed, bundled or sent through
telemetry; the only permitted state is `set`, `missing` or `invalid`.

```text
KB_INSTALL_CONFIG_REQUIRED
Owner: @kb-labs/plugin-x@4.1.0
Requirement: adapters.llm.apiKey (secret)
Current state: missing
Hint: kb-create doctor --fix --input adapters.llm.apiKey
```

`doctor --fix` must not invent a secret or silently choose between competing
providers. It may render safe manifest defaults, restore a receipt/snapshot,
rebuild derived config and ask a human/agent for required input through the
same `InstallRequest` schema. The subsequent engine run verifies the repaired
configuration, service graph and readiness before updating the receipt.

## Engine, receipt and snapshots

The V2 runtime receives the resolved action DAG and is responsible for
variables, step-level errors, retry policy, journal, lock and rollback.

After a verified apply, V2 writes an immutable receipt containing:

- normalized request and resolved artifacts (including hashes);
- expected service graph and hashes of generated configuration;
- engine journal/correlation ID and verification evidence;
- snapshot parent/ID and active channel/version axes.

Before update or uninstall, V2 creates a snapshot of receipt, generated
configuration, service graph, managed state and resolved artifacts. Failed
verification restores that snapshot; `rollback --snapshot <snapshot>` is explicit
and uses the same engine/recovery model.

## Errors, logs and diagnostics

CLI failures use the shared `clikit/diag` diagnostic and result envelope:

```text
ok, error { code, message, hint, correlationId, details }
```

Human mode renders the same catalogued `KB_*` code, message, hint and
correlation ID. JSON mode returns the shared error envelope. Wrapped Go causes
remain internal and are never serialized; unexpected causes are recorded in a
structured local log keyed by the correlation ID.

Each invocation writes a full local log. A failure additionally writes a
redacted dossier under `$PLATFORM_ROOT/installer/diagnostics/<correlation-id>/` with resolved plan,
receipt/snapshot metadata, engine journal, package-manager output, toolchain,
config hashes and the service graph. The CLI prints one recovery
command and the bundle path so users can attach it to an issue without manual
terminal reconstruction.

## Opt-in anonymous telemetry

With explicit consent only, V2 emits a small, non-blocking anonymous outcome
event: operation, stage, error code, duration, OS/architecture, selected
component count and channel. It never sends paths, repository/project names,
environment values, package-manager output, logs, tokens or the diagnostic
bundle. Offline/no-consent operation is behaviorally identical and telemetry
failure never changes the installation result.

## Test strategy: shard by contract and resources

| Shard | Source | Assertion | Network |
|---|---|---|---|
| `resolver-contract` | matrix + fixture catalog | request resolves/rejects with an explicit reason and exact graph | none |
| `config-contract` | resolved plan | graph renders valid config, no unexpected/missing service, ports/dependencies valid | none |
| `engine-recovery` | fake package/binary adapters | journal, partial failure, retry, rollback and doctor recovery | none |
| `doctor-manifest-contract` | manifests + effective-config fixtures | required/default/secret fields, provider bindings and repair-plan generation | none |
| `launcher-journey` | offline tarball/binary fixtures | fresh, explicit, rerun, update, uninstall and rollback | none |
| `service-profile` | isolated fixture per profile | the receipt's host starts and answers its health check | fixture/local |
| `release-smoke` | exact npm canary + released binaries | default fresh install and required runtime contract | real npm only |

Each shard owns a distinct HOME, platform/project roots, port allocation and
artifact namespace. Shards are never organised by test filename; they are
organised by the mutable resources and contract they own.

## Release gates

The launcher may be released only when all are true:

1. Default fresh install, explicit CI request, scenario/install and agent use
   the same resolved request/engine path.
2. `create`, `update`, `uninstall`, manifest-aware `doctor --fix` and rollback
   operate on receipts/snapshots, not legacy per-command state.
3. Default and every supported service profile pass the graph/config/status
   contract; required defaults pass readiness.
4. Offline matrix is deterministic; post-publish smoke passes the exact
   candidate artifacts.
5. Every failure emits a redacted diagnostic bundle and actionable error.

## Delivery sequence

1. Define V2 contracts and fixture catalog: request, matrix, resolved plan,
   receipt, snapshot and shared platform error schemas.
2. Complete the V2 runtime's resolved-plan application, journal and receipt
   events; it owns execution semantics rather than adapting old state.
3. Implement config/service graph renderer and verifier, then make offline
   config-contract tests authoritative.
4. Implement V2 fresh/default and explicit CI path, followed by install and
   agent adapters.
5. Add update/uninstall/doctor/rollback over snapshots and recovery plans.
6. Add redacted dossiers and consent-gated telemetry.
7. Run the full matrix before publishing the single production path.

## Existing decisions this completes

- `docs/adr/0028-human-and-agent-frontends-share-the-engine.md`
- `docs/adr/0031-deterministic-install-plans-and-recovery.md`
- `docs/adr/0035-breaking-cutover-for-the-new-installer-contract.md`
