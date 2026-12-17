# Project context across Studio, CLI and MCP

**Status: target architecture.** This document records the agreed direction;
it does not assert that every existing execution path already follows it.
See [ADR-0044](../adr/0044-project-registry-and-project-id.md) for project
identity and the registry, and [ADR-0043](../adr/0043-host-and-project-runtime-topology.md)
for project runtime routing.

## Interaction flow

The [project context interaction diagram](diagrams/project-context-flow.mmd)
is available in the architecture viewer under **Developer platform → Project
context**. It shows the three entry points, the registry, the platform boundary
and propagation to project execution and asynchronous work.

The diagram is a logical contract, not a claim that every operation travels
through the same process or protocol. A local CLI execution may resolve and
validate its context without an HTTP round trip. MCP identifies a project via
its connection URL; changing Studio's selection does not silently retarget an
existing MCP connection or a CLI in another directory. Work started from an
owned worktree or by a scheduler retains its originating project instead of
reselecting a project from a worker's current directory.

## Responsibilities and invariants

| Boundary | Responsibility |
| --- | --- |
| Studio | Select one registered project in the shared sidebar and pass its ID to project-scoped calls and plugin pages. Individual pages do not maintain a second active-project selector. |
| CLI | Resolve the registered owner from the current working directory, including supported owned worktrees, and automatically carry its ID into project-scoped execution. No persistent `project use` selection is required. |
| MCP | Bind a connection to the registered project identified by its project-scoped endpoint; calls and the available catalog use that project's context. |
| Core and platform entry boundary | Shared core contracts and registry resolution validate project identity; each entry boundary obtains its input and applies the relevant authentication and authorization checks. It constructs the execution context for the target project, including host-owned operations that do not start a project runtime. Downstream consumers do not reinterpret the entry mechanism. |
| Runtime, services and plugins | Consume the provided context for project configuration, operations and state. Do not select a different project from a process working directory, a UI preference or a separate fallback. Propagate the originating project through service calls and asynchronous work. |

Platform-scoped operations that do not need a project operate without one.
Project-scoped operations must fail with a useful typed error when their project
cannot be resolved or is unavailable; they must not silently use a different
project. Project identity is distinct from user or tenant identity: passing an
ID does not replace authorization.

## Migration and verification

The detailed stages and completion evidence are in the
[project context migration plan](project-context-migration.md).

- Replace the independent Workflow project selection with Studio's shared
  context; preserve isolation when switching projects on lists and detail pages.
- Audit CLI execution paths and project-scoped calls so that the same resolved
  ID reaches local and Gateway execution. Current coverage of `cwd` resolution
  is incomplete; see [S-196](../qa/scenarios/S-196-multiple-projects-current-context.md).
- Audit project context propagation through service calls, jobs and schedules;
  do not assume that the diagram describes their current implementation.
- Exercise two registered projects across Studio, CLI and MCP, including nested
  working directories, unknown projects, fast switches, delayed responses and
  project-scoped plugin operations. Relevant existing cases include
  [S-021](../qa/scenarios/S-021-studio-workflow-runs.md),
  [S-045](../qa/scenarios/S-045-project-mcp-tools.md),
  [S-196](../qa/scenarios/S-196-multiple-projects-current-context.md) and
  [S-337](../qa/scenarios/S-337-studio-agents-follow-selected-project.md).
