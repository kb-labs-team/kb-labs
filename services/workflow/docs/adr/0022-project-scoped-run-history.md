# ADR-0022: Project-Scoped Workflow Run History

**Date:** 2026-12-10
**Status:** Accepted
**Deciders:** KB Labs Team
**Tags:** workflow, persistence, projects, migration

## Context

The workflow engine already scopes cache keys and runtime ownership by registered
project ID, but persisted run records used the shared `workflows/<runId>.json`
namespace. Two projects using the same storage adapter could therefore see each
other's run history. Legacy records do not contain a reliable project owner, so
a shared or custom adapter cannot safely assign them after the fact.

## Decision

Persist each daemon run under
`workflow/projects/project-<registered-project-id-as-utf8-hex>/runs/<runId>.json`.
The project ID comes from the registry-backed runtime context. Preserve the
StateStore's per-record serialized read/write queue when changing its paths.

Import an old unscoped record only when runtime evidence proves all of the
following: the project root is canonical and matches the registered project
ID, the runtime is ready, and the active storage adapter is the built-in
filesystem adapter using its default project-private state path. Validate the
record against the workflow run schema and require its storage key to match its
run ID. Publish a byte-preserving copy without overwriting existing records or
deleting the source. Store a durable per-run decision so a later rollback can
import new legacy runs without resurrecting a previously imported run that was
deleted from scoped history. Skip or refuse ambiguous, malformed, symlinked,
or conflicting records.

This decision scopes persisted workflow run history only. It does not claim
project isolation for platform logs, live events, or SSE subscriptions.

## Consequences

### Positive

- Run detail and list queries read only the current project's history namespace.
- Existing history can be recovered when ownership is provable without
  modifying the source record.
- Ambiguous storage configurations fail closed instead of guessing ownership.

### Negative

- Existing custom or shared storage setups do not receive automatic legacy
  import; their records remain untouched and invisible to the scoped history.
- Log and live event backends need a separate project-scoping change.

## Rollout

1. Add project-scoped record paths while retaining current record-level access
   serialization.
2. Import only validated records from the proven default project-private
   filesystem path.
3. Keep S-198 planned until the installed project journey proves the behavior;
   add separate coverage before claiming log or live-event isolation.

## Alternatives Considered

1. **Keep the unscoped key and filter returned records** — rejected because the
   owner of a legacy record is not encoded and reads can leak foreign history.
2. **Import every record into the current project** — rejected because it can
   misassign shared-storage records.
3. **Delete legacy files after copying** — rejected because preserving the
   source gives operators a rollback path and avoids destructive migration.
