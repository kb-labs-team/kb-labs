# Activity protocol

This page describes the v1 Activity contract and its workspace bindings. Installed journey evidence remains outstanding. See
[ADR-0056](../adr/0056-activity-and-interactions.md), the
[implementation plan](../plans/2026-12-15-activity.md), and cases S-353–S-360.

## Publish from a plugin handler

Inside a handler, `useActivity()` returns the execution's
`ctx.platform.activity` adapter. The host supplies project and publisher
identity. If the caller passed a parent activity, new work inherits it by
default. Reading the hook has no side effects.

Declare access in the existing plugin manifest under
`permissions.platform.activity`. Omitted permissions grant no access.
Use `{ publish: true, update: true }` to report progress. Add `read: true`
to inspect the plugin's own work. To include other publishers, declare
`read: { sources: ['@kb-labs/example'] }`. The explicit wildcard `['*']`
includes all authorized sources in the current project. Reading a source
does not grant authority to update it.

```ts
import { useActivity } from '@kb-labs/sdk'

async function startReport(runId: string, total: number) {
  const activity = useActivity()
  if (!activity) return
  const work = await activity.create({
    title: 'Build report', requestKey: runId + ':start',
  })
  return activity.update({
    id: work.id, expectedVersion: work.version,
    requestKey: runId + ':initial-progress',
    patch: { progress: { completed: 0, total } },
  })
}
```

Create work once per run. For each subsequent update use the version returned
by the previous write. Reuse a request key only when retrying the same write.
On completion, set `patch.status` to `completed` or `failed`. Use
`activity.read(id)`, `activity.children(id)` and
`activity.snapshot({ view: 'live' })` to inspect work. Keep prompts, replies
and sensitive tool arguments out of titles, summaries and progress messages.

## Use the workspace bindings

Select a registered project first. The CLI resolves the project from the current
directory. From the project directory, read live work with the workspace CLI.

```bash
pnpm -s kb activity snapshot --input '{"view":"live"}' --json
```

The result contains `records` and an opaque `cursor`. Use the cursor with
`activity changes` to catch up after reconnecting. Start a fresh snapshot if the
server requests a resync.

External clients can access project-scoped operations through
`@kb-labs/sdk/platform`. Set `KB_API_KEY` to an authorized gateway token and
`KB_PROJECT_ID` to the registered project ID shown by
`pnpm -s kb project show --json`. Set `KB_GATEWAY_URL` to the gateway origin.

```ts
import { KBPlatform } from '@kb-labs/sdk/platform'

const { KB_API_KEY, KB_PROJECT_ID, KB_GATEWAY_URL } = process.env
if (!KB_API_KEY || !KB_PROJECT_ID || !KB_GATEWAY_URL) {
  throw new Error('Set KB_API_KEY, KB_PROJECT_ID and KB_GATEWAY_URL.')
}
const platform = new KBPlatform({ endpoint: KB_GATEWAY_URL, apiKey: KB_API_KEY })
const activity = platform.activity(KB_PROJECT_ID)
const snapshot = await activity.snapshot({ view: 'history', pageSize: 50 })
console.log(snapshot.records)
await platform.shutdown()
```

For direct REST access, send the operation input as JSON to the selected
project's REST route. The gateway returns the shared `ok` and `data` result
envelope, or an `ok: false` envelope with a structured error.

```bash
curl --fail-with-body \
  -H "Authorization: Bearer $KB_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"view":"live"}' \
  "$KB_GATEWAY_URL/api/v1/projects/$KB_PROJECT_ID/rest/activity/activity.snapshot"
```

The project MCP endpoint exposes the same input as tool arguments. For example,
call `kb-labs__activity_snapshot` with `{"view":"live"}`. Tool visibility and
results depend on the caller's permissions. In Studio, select **Activity** to
inspect **For you**, **Live** or **History**.

Publishers can create work with `activity.create` or
`activity.create({ source: 'release-agent', title: 'Prepare release', requestKey: 'release-42' })`
on the SDK client. Keep the same request key when retrying the same input.
Use the returned ID and version for subsequent updates. The owner reports the
outcome after accepting a command or interaction.

## Scope and ownership

Every operation requires validated tenant and project context. Resolve identity at entry and authorize each operation and resource on the server.
Apply the same checks to reads, counts, cursors, writes and parent references.
An inaccessible resource returns a structured unavailable or not-found result
without disclosing its contents. A cursor from another scope is rejected.
Publishers own their activities, transitions and request handlers. External agents need only the project API or SDK; execution stays with the owner. Attaching a child requires permission to
create it and attach to the accessible parent in the same scope. The server
assigns ownership from authenticated identity. Source labels are descriptive.
A shared token identifies the token principal and cannot establish individual
actor identity from a caller-supplied label.

## Records

| Record | Fields |
| --- | --- |
| Activity | `id`, `schemaVersion`, `source`, `owner`, `parentId?`, `rootId`, `title`, `status`, `startedAt`, `updatedAt`, `endedAt?`, `version`, `freshnessInterval?`, `progress?`, `summary?`, `outcome?`, `references[]` |
| Progress | `message?`, `completed?`, `total?`, `unit?`; omit percentage when total is unknown |
| Event | `id`, `schemaVersion`, `source`, `type`, `occurredAt`, `summary`, `references[]`, `activityId?` |
| Interaction | `id`, `schemaVersion`, `activityId`, `owner`, `kind`, `prompt`, `inputSchema`, `choices?`, `expiresAt?`, `status`, `version` |
| Reference | `entityRef: {kind, id}` or `artifactId`, plus `label`; resolve through an authorized handler |
| Transition | `sequence`, `recordType`, `recordId`, `version?`, `type`, `timestamp`, `data` |

Activity states are queued, running, paused, waiting, completed, failed and cancelled.
A parent has its own state. Counts summarize authorized children. Parent and root IDs are immutable; a root has its own ID as root ID. Terminal activities cannot return to running. Timestamps are UTC.
Freshness is derived from the last authoritative update and a declared interval.
Silence marks the record stale while preserving its last known state.
An independent event needs no activity and receives a sequence in the same
project change log as activity transitions.

## Operations

SDK, REST, CLI and MCP adapt the same operations, results and errors. Studio uses the same queries and submissions.

| Operation | Input | Result |
| --- | --- | --- |
| Create activity | source, title, optional parent, request key | activity |
| Update activity | ID, expected version, patch, request key | activity |
| Publish event | type, summary, references, optional activity, request key | event |
| Open interaction | activity ID, kind, prompt, schema, expiry, request key | interaction |
| Answer interaction | ID, expected version, answer, request key | receipt |
| Read | ID | current authorized record and available actions |
| Snapshot | view, filters, page size, optional page token | records, next page token, change cursor |
| Children | parent ID, page size, optional page token | authorized children, next page token |
| Changes | change cursor, page size | ordered transitions, next cursor, more flag |
| Pull answers | optional request ID, bounded page token | authorized receipts and answer payloads |
| Acknowledge or reconcile | interaction ID, delivery outcome, request key | owner-authorized receipt state |

Live selects queued, running, paused and waiting work. Inbox selects open interactions. History includes terminal work and independent events. Filter by source, time and outcome where applicable. Child pages and counts share the authorized snapshot boundary. A direct read returns current state without replaying history.

Creation and mutation keys are scoped to identity, project and operation.
Repeating a key with identical input returns the original result. Reusing it
with different input returns a conflict. An update compares the expected version
with the stored version and increments it on success. A stale update fails with
the current authorized version. Errors carry `code`, `message` and `hint` as
in ADR-0049.

A logical create request and response look like the following. Scope and actor
come from the authenticated connection.

```json
{"operation":"activity.create","input":{"source":"release-agent","title":"Prepare release","requestKey":"release-42"}}
```

```json
{"ok":true,"data":{"recordType":"activity","id":"act-42","schemaVersion":1,"source":"release-agent","owner":"publisher-7","rootId":"act-42","title":"Prepare release","status":"running","version":1,"startedAt":"2026-12-15T10:00:00Z","updatedAt":"2026-12-15T10:00:00Z","references":[],"supportedActions":[]}}
```

## Capture and retention

Activity has a dedicated Studio navigation section. No global Activity panel is required.
Each producer, including Workflow and Marketplace, opts in by explicitly
publishing activities or events under the same authorization rules. The host
propagates context only and never creates records based on type or duration.
Reads and status queries never create activity, regardless of latency. Source
labels confer no permissions.

The proposed configurable retention default is 14 days. Age terminal activities
from completion and standalone events from publication. Cleanup preserves queued,
running, paused and waiting work and unresolved requests. Apply retention within the
project; linked records never cross project boundaries.

## Actions and subscriptions

| Operation | Input | Result |
| --- | --- | --- |
| Control | ID, action, expected version, request key | pending command receipt |
| Subscribe or unsubscribe | activity ID, request key | current subscription state |
| List subscriptions | page size, page token | caller’s authorized subscriptions |

Advertise pause, resume, cancel and retry only when supported by the owner and
authorized for the current state. Reject unsupported commands without side effects.
Acceptance remains pending until the owner acknowledges the actual outcome.
An acknowledged pause sets the activity to paused, and an acknowledged resume
returns it to running.
Retry creates one linked attempt and preserves the original failure. Repeating the
same key returns the original receipt.

Subscriptions are unique per authenticated identity and activity. Notify on
important lifecycle changes, including completion, failure and cancellation, and
on requests for input. Include an authorized link to the record or request.
Progress ticks produce no notification. Unsubscribe stops subsequent
notifications while history remains available. Recheck access at delivery and
suppress content after revocation. Notification state does not resolve requests.

## Consistency and recovery

Persist the current record, version, transition and idempotency result atomically.
Snapshot pages share a consistent boundary and supply a cursor for later changes. Tokens are opaque, bounded and bound to scope, authorization and filters. Changes are ordered by
durable sequence and may be replayed. Deduplicate by sequence and apply record
versions monotonically. A record leaving a filtered view produces a removal
for previously visible records. Recheck access on every page and read. On
authorization changes invalidate affected cursors and require a fresh snapshot
so clients clear previously cached rows. Reading never dispatches work.
An expired cursor returns a resync instruction. Persist significant transitions
and completed records across restarts. EventBus notifications can prompt a refresh
but durable queries establish truth.

## Interactions

Requests move from open to accepted or expired. Accepted requests retain a separate
delivery state, including uncertain until reconciled by the owner.
Support choice, form, text and acknowledgement requests. Expose only permitted
choices and validate required fields against the declared schema. Human-only
approvals require a verified human identity and authorization. Machine credentials
and shared tokens cannot establish human identity. Block approval when verification
is unavailable.
Invalid input returns a corrective hint and leaves the request open. Expiry and owner availability are checked before accepting an answer.
Authorization applies to direct submissions as well as action discovery.

Accept one answer using an atomic version/state comparison and record a receipt.
Concurrent losers see the resolved state. An identical retry returns the original
receipt. Acceptance durably records the answer for its owner. It does not assert
that work succeeded. Store sensitive answers only as needed for restricted
delivery and exclude them from audit records. Audit the authenticated caller,
request ID, decision metadata and outcome. Notification read state is independent
of request state. History and ordinary change feeds contain no answer text.

External owners retrieve accepted answers by request ID or paged polling via
authorized API or MCP. The server derives the owner from authentication; callers cannot select another owner. No arbitrary callback URL is invoked. Persist delivery acknowledgments and
reconcile outstanding receipts after reconnect using the owner’s execution record.
A restart preserves the acceptance receipt and marks ambiguous execution uncertain. The owner uses the interaction ID
to deduplicate execution. If execution may have occurred and the outcome is
unknown, record uncertainty and require owner reconciliation before another
attempt. Never blindly retry a side effect. Only the owner reports subsequent
activity state. Expired requests cannot be answered. Unavailable handlers expose
an explanation and no usable action.

## Workflow example

Open **Activity → Live** and select a workflow. The root reports finished
steps and the total, including skipped and failed steps in the finished
count. Expand the tree for individual outcomes. A plugin that publishes
from a step inherits that step as its parent. Follow the plugin's session
reference when available. The project and the destination's permission
check still apply.

**Pause** lets work already in progress settle before another step starts.
Wait for the owner to confirm the pause. **Resume** continues the same run.
Use **Cancel** to end a run, including one waiting for approval. A cancelled
request can no longer resume the workflow. For a failed run, **Retry**
links a new attempt to the original failure. Follow the new run's reference
to inspect its steps. A progress update alone does not confirm a command.

Enabling or disabling an editable cron schedule publishes a History event
for the selected project. Repeating the same setting produces no event.
See [S-361](../qa/scenarios/S-361-workflow-activity.md) for the acceptance checks.

```mermaid
sequenceDiagram
    participant W as Workflow
    participant H as Execution host
    participant A as External agent
    participant P as Activity service
    participant M as MCP client
    W->>P: Publish step activity as owner
    W->>H: Invoke agent step with step activity ID
    H->>A: Start generic command with step activity ID as parent
    A->>P: Publish child activity and typed entity reference while running
    A->>P: Publish approval request
    M->>P: Read pending request
    M->>P: Submit authorized answer
    P-->>M: Accepted receipt
    A->>P: Pull authorized answers
    P-->>A: Accepted answer and interaction ID
    A->>P: Publish progress and outcome
    A-->>H: Return step result
    H-->>W: Complete step
```

The host owns invocation and result delivery. The agent and MCP client interact through the protocol. The host propagates the parent ID in execution context. The publisher explicitly supplies references; the host never infers them from command output.

## Safe clients and evolution

CLI, MCP, REST, SDK and Studio share action, interaction and subscription semantics.
Return action descriptors only when authorized and available, with a reason for
unavailable actions where disclosure is safe. Link descriptors carry a typed entity reference or artifact ID and label for observation
through authorized resolution. Control actions require a separately authorized
operation and explicit submission. Preserve summaries when links become unavailable.
Validate input on the server and reject unsupported schema versions with a
structured error. Clients tolerate unknown optional fields and render unknown
types as read-only summaries. Changing required fields or semantics requires a
new major contract version.
