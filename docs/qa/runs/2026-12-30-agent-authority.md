# Agent permissions and traces, 30 December 2026 UTC

The project gateway issued a temporary MCP token for one project. All three
reads worked and stopped working after revocation. An Activity approval made
while the token was being revoked did not restore access. A separate set of
tests found two paths that could incorrectly mark a turn successful.

## How a request reaches the service

1. The host resolves the project and builds its tools for the thread. Native
   and the isolated Codex App Server in Studio Ask use the same project packs.
   Codex also has a limited list of host-provided core tools.
2. The SDK intersects profile restrictions before dispatch. A selected tool
   still needs its capability, network scope, access profile and project grant.
   The MCP pack resolves deferred catalog calls to a concrete server and method.
3. For an operation requiring confirmation, Activity records an operator
   answer. The chat identifies the server and method. The receipt covers the
   actual operation. A model risk assessment cannot grant MCP access.
4. The project pack checks the current grant again before invoking the tool.
   The gateway authenticates the bearer and resolves the effective project
   permissions. The MCP service enforces its own policy on listing and calling.
   A user confirmation changes none of those permissions.

The fixture uses the real local auth middleware, token and revocation routes,
project routing and daemon over loopback HTTP. It creates a separate project
connection using a temporary header reference. The secret-free built-in
connection remains a distinct path. The experiment does not provision tokens
for existing installations or change the default project. A host permission
check on a process is not an operating-system sandbox.

## What failed and what changed

| Finding | Change | Evidence |
| --- | --- | --- |
| A project-scoped token could read a workflow and preview a plugin but could never list a log summary. The service required the organization-only permission to read users. | H28 adds `project-log-summary:read` alongside `projects:read`. Existing operator access remains. The new path excludes records without a matching tenant and project. | The original permission-store and daemon tests failed before the change. All 49 focused tests across seven files passed after it. |
| A provider process could exit normally after emitting only progress. | H25 checks final response, terminal protocol event and exit status. | Progress-only, empty and truncated streams fail. |
| A resumed vendor session counted prior turns again. | H26 records vendor turn deltas and native requests separately. Missing counters stay unknown. | A controlled second turn reported 56 new tokens against 165 cumulative tokens. |
| Text such as “Запомни” in a translation task became a lasting instruction. | H29 removes automatic memory actions triggered by words in the user message. The turn stays in the conversation. Explicit SDK persistence and memory tools remain. | Three new regression cases failed on the previous implementation. The focused run passed 117 tests. |
| Studio created an empty run writer. CLI passed the whole event to it. Trace stats inferred success from silence. | H30 projects operational fields through one mapper, indexes by run ID and requires explicit root completion. Missing completion is incomplete. | Six new checks failed before the change. The focused run passed 30 tests. |
| Full filtered prompts went to debug events on every invocation. | H31 makes provider snapshots opt-in and preserves missing token measurements. | Three new checks failed before the change. The focused run passed 96 tests. |

The focused runs overlap. Their counts cannot be added to estimate coverage.

## Storage impact

Replaying the first two complete rounds of E09 through the H30 projection
covered 48 Native sessions, 3,077 journal events and 236 provider calls.
The duplicate session trace originally occupied 4,348,932 bytes. Its projected
size is 401,063 bytes. Separately, debug entries accounted for 3,271,561 bytes
of the original event journal. These are replay estimates of serialized data,
not disk allocation or a reduction in model input. The original conversation
journal still carries user turns and tool results for recovery. Earlier session
files were left intact.

## Reproduction and limits

The [Studio protocol](../../../plugins/agents/eval/studio/protocol.txt) separates
transport controls, deterministic model calls and live model trials. At H31,
three direct service controls and nine scripted Native turns passed. Each
topic was approved, declined and approved after revocation. The negative
cases required failed run status and failed tool events even when the script
offered a final answer. Denied log and workflow requests made zero upstream
reads. No browser, real user decision or production deployment is claimed.
A Playwright case for the installed local Studio is recorded under S-374.16.
