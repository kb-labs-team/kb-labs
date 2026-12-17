# Architecture guide

This directory is the starting point for architecture diagrams and flows. The
machine-readable [architecture catalog](architecture.yaml) also provides the
C1–C4 navigation used by the architecture viewer. Documents and diagrams can
describe current behavior, a target, or an experiment: check each document's
status before relying on it.

## System maps

- [System overview](00-system-overview.md) — draft overview and responsibilities.
- [C1: platform](diagrams/c1-platform.mmd) — system context.
- [C2: developer platform](diagrams/c2-developer-platform.mmd) and
  [Studio](diagrams/c2-studio.mmd) — containers.
- [C3: Gateway](diagrams/c3-gateway.mmd) — Gateway components.
- C4 entries and related source documents are listed in the
  [architecture catalog](architecture.yaml); not every entry has a separate diagram.

## Cross-cutting flows

- [Activity protocol](activity-protocol.md) — proposed publication, observation
  and interaction flow for SDK, CLI, REST, MCP and Studio.

- [Project context across Studio, CLI and MCP](project-context-flow.md) —
  target selection, validation and propagation through project execution.
  [Mermaid diagram](diagrams/project-context-flow.mmd).
- [Project context migration plan](project-context-migration.md) — staged
  implementation, trust boundaries and verification criteria.
- [Platform adapter pipeline](platform-adapter-pipeline.md).
- [Environment execution boundary](environment-execution-boundary.md) and
  [execution isolation](execution-isolation.md).
- [Gateway execution architecture](gateway-execution-architecture.md) — check
  the document's experimental status.

The [target architecture](target/) and [architecture decisions](../adr/)
provide the broader design and decision history. Add new maps and flows here
and register viewer-relevant documents in `architecture.yaml`.
