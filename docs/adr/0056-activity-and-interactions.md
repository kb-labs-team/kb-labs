# ADR-0056: Activity and interactions

**Date:** 2026-12-15  
**Status:** Proposed  
**Deciders:** KB Labs Team  
**Tags:** activity, runtime, studio, interactions

## Context

Developers need to follow work initiated by CLI, MCP, services and external
agents, including work that requests a decision or input. Studio should present
this information without requiring knowledge of individual plugins. Clients
must agree on identity and outcomes across reconnects and restarts.

The target contract is specified by [S-353](../qa/scenarios/S-353-activity-publish.md),
[S-354](../qa/scenarios/S-354-activity-center.md),
[S-355](../qa/scenarios/S-355-activity-interactions.md),
[S-356](../qa/scenarios/S-356-activity-recovery.md),
[S-357](../qa/scenarios/S-357-activity-scope.md) and
[S-358](../qa/scenarios/S-358-activity-controls.md). Full installed journey
evidence remains outstanding.

## Decision

Introduce a platform-owned Activity capability for publishing work, querying its
state and resolving interactions. The following diagram describes the target
boundaries.

```mermaid
flowchart TD
  CLI[CLI] --> API[Project API]
  MCP[MCP] --> API
  Studio[Studio] --> API
  Runtime[Runtime and publishers] --> API
  API --> Activity[Activity service]
  Activity --> DB[Platform-owned IDocumentDatabase]
  Activity --> Bus[EventBus hints]
  Bus --> Studio
  Activity --> Owner[Owning service]
  Owner --> Activity
```

### Publication and context

1. Resolve and authorize project context at the entry boundary. Scope all reads,
   writes, parent links and cursors to that project. Platform operations without
   a project retain their separate scope.
2. Give each activity a stable identity, source, start time, status and version.
   Children have independent state and parent links. A parent retains its own
   status when children finish. Show progress only when the publisher supplies
   meaningful values.
3. Propagate activity context through runtime execution, including CLI and MCP
   calls and queued work. Persist the context needed by the receiving worker.
   Keep tracing and correlation IDs separate from activity identity so that
   observation survives changes in execution traces.
4. Require creation request keys for safe retries and version checks for
   updates. Reuse the original result for the same key and payload. Reject
   changed payloads or stale updates with a structured conflict.

### Persistence and observation

The platform owns the `IDocumentDatabase` boundary for activity state. Commit
state, significant lifecycle changes and idempotency records atomically.
Publish EventBus hints after durable changes so connected clients can refresh.
Hints may be missed or repeated and are not the history.

Expose bounded snapshots and ordered, paginated changes with project-scoped
cursors. Replaying a page must never trigger work or repeat a response. An
expired cursor requires an explicit resync from a fresh snapshot. Persist
significant transitions across restart. Mark a silent publisher stale after its
freshness interval and show its last known state and timestamp. Silence alone
never fails or restarts work.

### Capture and retention

Activity has its own Studio navigation section. The proposed capture policy
asks producers to opt in through explicit publication, including Workflow and
Marketplace. All publishers follow the same ownership and authorization rules.
The host propagates context only and creates no records based on operation type
or duration. Ordinary reads create no activity. Publishers may also submit
independent events. The proposed configurable retention default is 14
days from completion for terminal work and publication for events. Preserve
nonterminal work and its open requests; cleanup stays within project scope.

### Interactions and ownership

The owner declares the request, permitted choices or input constraints and
expiry. The platform authorizes the caller, validates the answer and atomically
accepts at most one decision. Retried responses return the original receipt.
Invalid input leaves the request open. Expired requests and unavailable owners
have no executable action.

The owning service executes the accepted command and publishes its actual
outcome. Acceptance does not imply completion. Delivery and recovery must
prevent repeated side effects, including after a lost response or restart.
Where the owner cannot establish whether a side effect occurred, expose the
uncertainty for recovery instead of claiming success or blindly repeating it.

Owners advertise supported pause, resume, cancel and retry actions for the
current state. Commands require authorization and owner acknowledgement.
Retry creates one linked attempt and preserves the original failure. Requests
may use choices, forms or acknowledgements with server-validated constraints.

Subscriptions are unique per identity and activity. Notify for significant
changes such as requests and completion, with access rechecked at delivery.
Progress alone sends no notification. Unsubscribe stops future delivery while
history remains available to authorized readers.

Plugin handlers declare Activity access in the existing manifest permission
system. The host checks publication, updates and reads separately. By default
there is no grant. A basic read grant covers the publisher's own records.
Reading other sources requires an explicit allowlist or wildcard within the
authorized project. A workflow parent link grants no access to its history.
Both the hook and the handler context use this same execution scope.
Workers receive a host-signed scope for IPC. In-process execution assumes
trusted code because it shares the host's memory.

Future role-based policies must fail closed when permission or human identity
cannot be verified. Machine credentials cannot satisfy human-only approval.
Secured verification is supplemental under the current release decision.

Studio renders generic activity, history and request views using the shared
contract. It has no plugin-specific knowledge or execution dependencies.
Publishers use the platform contract and have no dependency on each other or
Studio. CLI and MCP use the same authorization and state transitions.

### Related records

Audit records identify the authenticated actor and action without storing answer
contents. Notifications track delivery and read state independently of the
request. Artifact links refer to separately authorized resources and may become
unavailable. Preserve the activity summary when a publisher or artifact is
removed and explain unavailable actions.

Studio resolves a request's links through its parent activity. For example,
an agent request links to its session, where the operator can review the
command. Opening the session leaves the approval pending.

A plugin can link to a business report by declaring an `activityReferences`
entry with an `href` such as `https://reports.example.com/reports/{id}`.
The project service checks the declared permission and local resource before
returning the link. It never fetches the external report. Studio shows the
host and full URL before leaving its origin. Cancelling keeps the user in
Studio. Each external visit requires a fresh decision.

## Alternatives

- **Use traces as the activity store.** Traces describe execution segments and
  cannot supply durable user decisions or a stable work tree.
- **Build a separate Studio integration for each publisher.** This couples the
  UI to plugins and leaves CLI and MCP without a shared view.
- **Use the EventBus as the source of truth.** Live delivery alone cannot
  support durable replay, atomic decisions or recovery after disconnection.

## Consequences

The platform must provide transactional persistence, authorization and bounded
replay. Owners must implement safe command handling and report outcomes.
Clients must handle conflicts, stale state, unavailable actions and resync.
The shared contract allows CLI-only operation and optional Studio and MCP
without requiring a publisher-specific UI.

## References

- [Activity implementation plan](../plans/2026-12-15-activity.md)
- [Activity protocol](../architecture/activity-protocol.md)
- [ADR-0050](./0050-product-cases-are-the-specification.md)
