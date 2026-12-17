# Project context migration plan

**Status: design, not implemented.** The [project context flow](project-context-flow.md)
defines the target. This plan separates deliverable changes so that each can
be reviewed and verified without claiming that the whole migration is complete.
The outcome is that a developer can work with projects A and B through Studio,
CLI and MCP without one project's selection, configuration or work leaking into
the other.

## Constraints and existing seams

- The registry and identity rules remain owned by
  [ADR-0044](../adr/0044-project-registry-and-project-id.md). The host already
  resolves project service routes by exact ID and checks availability; a
  project runtime binds an ID and root. Keep the separate runtime topology in
  [ADR-0043](../adr/0043-host-and-project-runtime-topology.md).
- Resolve at an entry boundary, then explicitly carry the resolved context.
  Project identity, user/tenant identity and execution working directory are
  distinct. In particular, a workflow worktree can be outside the owning
  project's root. Do not treat `tenantId`, a worker's `cwd`, or a mutable
  process-wide variable as the project identity.
- Preserve the existing CLI transport decision in
  [product decisions](../product/decisions.md): a verified secured installed
  Gateway with no explicit override uses the project runtime route; local mode
  and explicit or unverified Gateway targets keep their existing execution
  paths. A locally resolved ID or path must not be sent to an unverified remote
  as a side effect of this migration.
- Project scope is required only for project operations. Platform commands,
  catalog operations and platform adapters remain usable without a project.
  Authentication and authorization remain independent of project resolution.

## Target contract

At a trusted entry boundary, resolve a registered project to a stable ID and
the authoritative information needed locally for execution. Represent platform
and project execution as distinguishable scopes, so a project operation cannot
proceed with an absent or silently substituted project. Downstream execution
consumes that context; it does not rerun Studio selection or infer ownership
from an execution directory. Carry an ID across transport boundaries and resolve
or verify local paths on the receiving side; a client-provided filesystem path
is not proof of identity or authorization.

**Core ownership:** put the shared scope contract and reusable project identity
resolution/validation against the existing registry in the appropriate core
packages. Studio, CLI and MCP adapters remain responsible for obtaining their
input (selection, working directory or endpoint) and invoking that common
mechanism; core must not read UI state or choose a surface's active project.
Authentication and authorization are performed at the relevant entry boundary,
not by the registry. Confirm package placement and avoid duplicating existing
registry types before introducing a new abstraction.

Separate strict execution lookup from registry management: project execution
requires the exact registered ID and validates the applicable project state;
management commands such as `project show <ref>` may continue to resolve a
name or path. Do not mask registry corruption as an unknown project. Host-owned
project operations such as Marketplace plugin management need the same execution
identity guarantees even when they do not start a project runtime.

Prefer an explicit, immutable execution context over process-global state.
The exact type, location and set of fields must be established against existing
contracts during stage 1; this is not a new public SDK or wire format yet.
Runtime-local logging context may derive from it, but is not its source of truth.
Only expose project fields to a plugin when an actual use case needs them; a
plugin already isolated in its project runtime need not receive a host path.

## Stages

Each implementation stage starts with its affected product cases, then a
failing Journey or Studio e2e claim, integration/unit coverage, and finally
the code. Keep existing step IDs. The stages can be separate reviewable changes;
do not remove a working execution path before its replacement is exercised.

| Stage | Change | Completion evidence |
| --- | --- | --- |
| 0. Inventory and cases | Map each project-scoped command, route, plugin and background entry point to its current owner and source of identity. Update [S-021](../qa/scenarios/S-021-studio-workflow-runs.md), [S-045](../qa/scenarios/S-045-project-mcp-tools.md), [S-124](../qa/scenarios/S-124-project-management-studio-and-cli.md), [S-182](../qa/scenarios/S-182-studio-marketplace-commit-install.md), [S-196](../qa/scenarios/S-196-multiple-projects-current-context.md), [S-198](../qa/scenarios/S-198-workflows-and-crons-across-projects.md), [S-199](../qa/scenarios/S-199-project-plugin-isolation.md), [S-204](../qa/scenarios/S-204-project-plugin-settings.md), [S-337](../qa/scenarios/S-337-studio-agents-follow-selected-project.md) and other affected cases as appropriate. Record gaps before changing behavior. | Case validation passes; each changed behavior has an observable outcome and a named e2e owner. The two-project fixture has distinct project data and plugins. |
| 1. Scope and trusted boundaries | Define the smallest shared scope contract and reusable strict execution lookup in core, reusing the existing registry. Apply them at host-owned project operations as well as runtime ingress; reject mismatches while retaining management lookup by name/path. Do not introduce a global current project or change transport routing. | Integration tests cover platform scope, valid A/B, unknown/disabled/missing project, registry corruption, exact-ID execution, management references, mismatched identity, authorization and concurrent A/B execution. Existing host and runtime tests remain green. |
| 2. CLI resolution | Reuse a single project-resolution result for config, command dispatch, `project show` and `mcp config`, preserving owning-project resolution for registered worktrees. Carry the resolved ID through local execution or the appropriate existing transport without deriving it again from a worker directory. Audit conflicting environment overrides such as `KB_PROJECT_ID` and `KB_PROJECT_ROOT` so they cannot silently substitute B for A. Migrate the workflow HTTP client and Marketplace client/API as coordinated slices: project operations use the bound ID; only trusted receiving code resolves its local root. Preserve platform and read-only all-project operations and the marked-checkout lock rules. | Journey tests invoke real system, service and plugin commands from roots, nested directories and supported worktrees; unknown/disabled/missing projects fail clearly; platform commands work outside a project. Verify each supported CLI execution path, including the Gateway trust decision for plugin dispatch. |
| 3. Studio selection | Remove the independent Workflow picker and its `kb.workflow.projectId` state on all six workflow screens. Use the existing sidebar context for reads and actions. Reset project-bound detail, form, modal and subscription state on switch; a submitted mutation remains bound to its original project. Validate deep links at navigation without allowing an old URL to override a later manual selection. Marketplace project plugin actions use the same context; keep the registry catalog and platform adapters platform-scoped. | Studio e2e switches A → B → A, including delayed/error responses, cache hits, SSE/WS, in-flight actions, the same resource ID in both projects, collapsed sidebar and a missing detail. No stale action or event is applied to B. Update tests that seed the old key or expect the Marketplace project dropdown. |
| 4. Services and asynchronous work | Audit REST, workflow, cron, queues, workers, child work and retries. Carry or bind the originating project at each actual boundary; verify it agrees with the runtime or project-scoped namespace before execution. Invalidate or revalidate runtime ownership after registry changes, including CLI removal; define already-running versus new work separately. Preserve the owning project when work uses a worktree. For remove/re-add and disable/re-enable, give each registration a distinct lifecycle identity while retaining the path-derived public project ID and state directory. Serialize lifecycle changes against admission, and keep historical records separate from work that a new registration may consume. | Integration and installed Journey tests enqueue in A, switch to B, restart/retry and observe work only in A. Test identical job/run identifiers in A and B, mismatched context, removal/disable while a runtime is warm, remove/re-add at the same path, disable/re-enable, old queued work, cron submissions, retries, worker claim/dequeue, in-flight completion, rerun as a separate execution, and project-specific plugin/config access. |
| 5. MCP and end-to-end parity | Retain project-scoped MCP URLs; share the CLI resolution result when generating configuration. Verify route validation, runtime/catalog binding and execution against the same registered project as CLI and Studio. | MCP A cannot discover or invoke B-only tools; invalid project IDs do not reach a runtime. A representative operation has the same project outcome through CLI and MCP, and Studio displays the same project's resulting state. |
| 6. Remove bypasses and close migration | Remove superseded selectors, duplicated resolution and unsafe fallbacks only when their consumers and tests have moved. Audit remaining `cwd`, environment, local storage and unscoped routes, distinguishing legitimate execution directories and platform operations. | No project-scoped operation depends on another independently selected project; targeted tests and the relevant installed Journey pass. Update diagrams and docs to distinguish completed stages from outstanding ones. |

Stages 2 and 3 may proceed independently after the boundary contract in stage 1.
Stage 4 can be split by service and queue, but each migrated path must retain
its own isolation checks. Stage 5 starts with existing MCP routing and tests;
it is not a mandate to replace a working endpoint.

## Stored work and rollout

First inventory whether ownership is already guaranteed by a project-scoped
store, queue or runtime; do not rewrite every historical record by default.
For a record whose owner cannot be proven from its existing storage boundary or
metadata, define an explicit recovery or migration path before changing that
consumer. Never guess the first registered project or the worker's directory.
When a project is removed, disabled or its root disappears between enqueue and
execution, fail or hold the work with a visible, actionable error; do not run it
in a different project. Preserve data while ownership is unresolved.
The same canonical path can yield the same ID after removal and re-registration;
ID equality alone must not automatically resume old queued work. The recovery
policy, including what happens to already-running operations and how a user
resumes eligible work, must be specified and tested before implementing that
lifecycle change.

The migration has no new compatibility reader or legacy selector. Individual
stages preserve the already-supported paths until their replacement has passed
the corresponding cases; test fixture keys must move with the Studio change.

### Release gate: workflow registration lifecycle (S-198.11/.12)

`S-198.11` and `S-198.12` are `release: true` and remain `status: planned`.
The current remove/re-register Journey check verifies survival of the
path-derived public ID, state directory and a state marker. It does not prove
queue isolation and does not provide evidence for either release claim.

#### Current risks

- [Registry file locking](../../core/project-registry/src/file-lock.ts) does
  not provide a reliable mutex. Even with `preserveLiveOwner`, two stale
  breakers can observe the old file and one can rename a newly acquired lock.
  Restoring it afterward cannot undo concurrent entry. The default also permits
  eviction of a live owner after 30 seconds. PID checks and elapsed time cannot
  establish exclusive ownership.
- [Registry writes](../../core/project-registry/src/registry.ts) sync the
  temporary file and rename it without syncing the containing directory.
  Atomic visibility alone does not establish crash durability.
- [Host shutdown](../../services/host/app/src/project-runtime/manager.ts)
  can swallow launcher stop failures. [Worker shutdown](../../services/workflow/daemon/src/worker.ts)
  waits for tracked jobs but does not establish that an already-started
  dequeue has finished. Maintenance must account for Host, standalone daemons
  and orphan workers before declaring the system quiescent.
- The [workflow lock](../../services/workflow/engine/src/lock.ts) has a
  five-second TTL and separate get/delete operations. A delayed writer can
  outlive its lease, and release can delete a successor's lock.
  The [scheduler](../../services/workflow/engine/src/scheduler.ts) removes a
  cache entry before the worker marks the job started. A crash in that gap can
  lose dispatch, and a lock around cache operations alone cannot make the
  durable state transition atomic.

#### Proposed migration and admission

1. Establish exclusive registry mutation for every writer, including CLI,
   Host and maintenance. Prefer an OS lock on a stable inode that is never
   replaced or unlinked while writers may exist. Verify the supported
   platforms and filesystems. If this cannot be guaranteed, fail closed and
   require verified offline recovery. Sync the replacement file and containing
   directory where supported, and test crash recovery and error reporting.

   The separate [directory-lock primitive](../../core/project-registry/src/registry-directory-lock.ts)
   is an unconnected experiment for local macOS/Linux filesystems. It relies on
   atomic directory rename on the same filesystem and a matching kernel boot
   session and PID namespace. Linux checks both boot ID and PID namespace.
   macOS checks the native kernel boot-session UUID. Shared filesystems across
   hosts or PID namespaces are unsupported. An unidentifiable environment,
   foreign marker or malformed owner must fail closed and require verified
   offline recovery. An empty directory cannot represent an admitted owner
   under this protocol because publication includes the marker.

   A v1 stale breaker can rename a live v2 directory. Prove that all v1 writers
   have stopped before migration and prevent them from restarting against v2.
   A separate lock path prevents that rename but cannot make concurrent v1/v2
   writes safe. The primitive is used only by the separately provisioned
   v2-only registry. Provisioning prepares a populated directory inside a
   private container, renames it to the canonical data path, then publishes a
   non-replacing symlink. A legacy writer holding its destination lock makes
   that destination nonempty, so the rename fails. Staging must remain private
   to provisioning. Unexpected staging entries cause provisioning to fail.
   The API returns the canonical
   data path after directory syncs. A failed provision preserves the private
   container for inspection. The parent and its ancestors must be trusted and
   stable. Path checks cannot protect against a hostile process with the same
   user identity changing directories between system calls. Existing v1 roots
   remain unconnected and require a verified offline cutover. The v2 gate
   serializes admission callbacks with lifecycle changes and retains the lock
   until the callback settles. Callbacks must await all admission work. These
   components do not establish full workflow lifecycle or dispatch guarantees.
2. Define a registration identity that changes only on remove/re-add and
   remains stable across restart, repeated add and disable/re-enable.
   Preserve the public ID, state directory and readable history. Serialize
   lifecycle changes and admission under the same reliable boundary. A
   successful admission before mutation is in flight and may finish. Later
   submissions, retries, child invocations and claims for the removed
   registration must be rejected or held. While disabled, no new work may
   start. Specify a separate admission invalidation policy for requests
   deferred before disable, so re-enable cannot silently authorize stale
   requests. Re-enable may resume only work proven to belong to the same
   registration. Checking before an independently destructive dequeue is
   insufficient.
3. Persist a dispatch record with the registration identity, unique dispatch
   ID, due time and state. Treat the cache as a rebuildable index. Use atomic
   conditional state transitions and protect every read-modify-write path,
   including retry and cancellation. Persist retry intent before acknowledging
   it. Validate active registration and identity in the same serialization
   boundary as admission and remove/disable. Keep old records inspectable.
   Define how startup cleanup, resume, child reconciliation and replay verify
   ownership. Hold unverified work for explicit recovery.

   The current [IStorage contract](../../core/platform/src/adapters/storage.ts)
   has unconditional read/write/delete operations and optional metadata.
   The [FS adapter](../../adapters/fs/src/index.ts) publishes regular files
   by atomic rename, which can still overwrite a newer version. The
   [S3 adapter](../../adapters/s3/src/index.ts) uses unconditional puts.
   The in-process record queue only orders operations sharing the same
   adapter object. The workflow cache lock expires after five seconds and
   releases with separate get/delete operations. None provides a durable
   conditional claim across independent writers.

   Before implementing claims, choose and verify either versioned conditional
   writes on every supported backend or a single writer with proven exclusive
   access for every read-modify-write path. Audit direct saves, deletion,
   cancellation, retries, reruns and startup import/reconciliation. A
   conditional run update alone cannot serialize admission against registry
   removal. Define the shared admission boundary and lock order. Hold work
   when a backend cannot provide the required guarantee. Any public storage
   capability change needs its own case-first decision and adapter/proxy tests.
4. Resolve the crash window between durable claim and physical process spawn
   before shipping. Specify how a claim is reconciled with a spawned process,
   how duplicate execution is prevented, and what happens when side effects
   cannot be determined. Do not automatically replay an ambiguous claim.
   `rerun` creates a new run from source inputs and is distinct from resume.
5. For v1 to v2, block old writers and stop all relevant processes. Verify
   termination and outstanding work, including standalone daemons and orphan
   workers. A stop request or successful Host return alone is insufficient.
   Take a backup, acquire the verified lock, validate the registry, migrate
   under that lock and durably commit. Specify interruption and rollback
   handling before rollout. Inventory legacy queued work and hold records whose
   ownership cannot be proven. Any approved migration of eligible work must
   be explicit and auditable. Never infer ownership from path, public ID or
   worker directory. Do not restart old binaries against v2 state.

#### Acceptance and release decision

Update the product cases first, then add Journey claims and integration tests
before implementation. Exercise real Studio remove/re-add and disable/re-enable
against a warm runtime and a real cron/queue/worker path. Force races before
and after admission, including retry and child dispatch. Verify that admitted
work may finish, old work cannot start after mutation, project B is unaffected,
and history remains readable.

Test concurrent writers and stale breakers, a live owner exceeding 30 seconds,
shutdown with a pending dequeue or failed stop, migration with old writers
present, and interruption around registry replacement, claim and spawn.
Verify durable retry and index reconstruction after restart. Use independent
processes to race claims for the same dispatch and assert exactly one winner.
Delay a writer beyond the cache TTL while racing cancellation and retry, and
verify that no update is lost. Interrupt after durable claim and before spawn
or cache cleanup, then verify the explicit recovery policy. Exercise the
selected storage capability through its real adapter and any proxy, and test
remove/disable against admission under the shared boundary. Release remains
blocked until the ownership protocol, ambiguous-spawn recovery policy and
these claims are demonstrated. No automatic recovery guarantee is assumed.

### Release evidence gap: Host project lookup (S-196.10)

The [Studio e2e](../../e2e/studio/scenarios/default/cases/marketplace.spec.ts)
currently checks inventory by registered ID, name, path and unknown ID, plus
an install request using the project name. It does not establish a successful
install by exact ID, rejection of install by path or unknown ID, rejection of
both operations for disabled or missing-directory projects, preservation of
the typed registry error, or absence of project-state changes. The
[isolated route tests](../../services/host/app/src/__tests__/plugins-routes.test.ts)
exercise some of these branches with a stub Marketplace client. They provide
useful boundary coverage and cannot prove real installation or persistence.

Before accepting the release claim, run the real Host with a dedicated
`KB_HOME`, temporary project roots and a known available fixture package.
Exercise GET and POST for the exact ID and each invalid reference, including
disabled and missing-directory records. Verify the valid installation only
changes the fixture project and invalid requests leave inventory and state
unchanged. Corrupt only the isolated registry and assert
`KB_PROJECT_REGISTRY_CORRUPT` for both operations. Do not modify a shared
registry or install into an existing user project to obtain this evidence.
Management lookup by name/path remains a separate contract. Until the isolated
end-to-end run passes, record the missing evidence and keep S-196.10 open.

## Known seams to inspect

### Host plugin inventory and a project that is also the platform root

The current local Host plugin inventory has a known limitation: if a registered
project's canonical root is the same directory as the Host `platformRoot`,
`GET /api/v1/plugins?projectId=<project-id>` resolves the ID and then returns
HTTP 500 (`KB_RUNTIME_UNEXPECTED`). Host always asks Marketplace for
`scope=project`, while Marketplace deliberately rejects project and platform
scopes that resolve to the same root (`SCOPE_PROJECT_EQUALS_PLATFORM`). The
existing product decision keeps same-root marketplace state platform-owned;
this migration slice does not change that ownership rule. Use a distinct
registered project root when verifying project-scoped plugin inventory. The
Host error mapping is also too broad and should preserve the typed Marketplace
scope error in a follow-up case-backed change.

- Studio's separate selection: `studio/app/src/modules/workflow/components/shared/WorkflowProjectPicker.tsx`.
- CLI startup and transport branch: `cli/bin/src/runtime/bootstrap.ts` and
  `cli/bin/src/runtime/command-scope.ts`; worktree resolution:
  `core/workspace/src/workspace/root-resolver.ts`.
- Existing environment-derived config: `core/runtime/src/config-loader.ts`;
  workflow startup and worker: `services/workflow/daemon/src/bootstrap.ts`
  and `services/workflow/daemon/src/worker.ts`.
- Workflow client project selection: `services/workflow/entry/src/http-client.ts`;
  Marketplace project operations: `services/host/app/src/plugins-routes.ts` and
  `services/marketplace/api/src/scope-parser.ts`.
- Host binding: `services/host/app/src/project-runtime/routing.ts` and
  `services/project-runtime/app/src/runtime.ts`.
- MCP project setup: `services/mcp/app/src/bootstrap.ts`; existing parity and
  isolation Journey checks: `e2e/journey/mcp_project_steps.py`.

## Done means

The cases and their e2e claims pass on the installed platform in the applicable
local and secured modes; the same registered project is observed across all
three entry points; concurrent projects and their background work remain
isolated; and no obsolete selection or fallback is still used for migrated
project operations. The architecture guide and diagrams then describe the
implemented state, with any deferred paths called out explicitly.
