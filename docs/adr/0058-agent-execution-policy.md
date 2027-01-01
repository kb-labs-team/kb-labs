# ADR-0058: Agent execution policy

**Date:** 2026-12-15  
**Status:** Proposed  
**Deciders:** KB Labs Team  
**Tags:** agents, execution, context, analytics

## Context

Developers need predictable control of model effort, tool authority and context
cost over long runs. Existing Agents code contains planning, guards and context
filtering, but these pieces do not establish the complete user-facing policy.
The target behavior is described by [S-368](../qa/scenarios/S-368-agent-model-routing.md),
[S-369](../qa/scenarios/S-369-agent-tool-policy.md) and
[S-370](../qa/scenarios/S-370-agent-context-accounting.md). These cases remain
planned pending implementation and verification.

## Decision

### Model selection and planning

Expose small, medium and large model tiers and supported reasoning settings through a provider capability mapping. Save settings per chat and allow changes between turns. Delegated tasks follow their model instructions within policy.
Resolve the effective settings before each call and show the selected settings
and routing reason. Automatic escalation follows explicit conditions and a
bounded budget. Unsupported settings produce an actionable error. Preserve
attempt-level usage when routing changes.

Plan Mode restricts tools to exploration, planning and explicitly permitted
support operations. Store the plan independently of the model context. Approval
must identify the current plan version. Require a valid approval before
executing that version and invalidate approval when the plan changes. CLI,
Studio and API use the same execution boundary.

### Tool authority

Apply deterministic restrictions at the tool execution boundary, including
inherited restrictions for child tasks. Ask permits reads and session plans.
Other permitted writes and shell commands wait for an operator decision, with
explicit session-scoped grants (`approve_session` for exact bounded read-only
or dev/test commands, `approve_session_edits` for ordinary non-sensitive
workspace edits) and project-scoped grants (`approve_project` for exact bounded
read-only inspection commands only).

Auto handles routine reads, scoped non-sensitive edits, and direct-argv
(`shell: false`) bounded read-only shell commands without a model call.
On unsandboxed hosts, bounded local dev/test/build commands require an explicit
one-click session trust decision (`approve_session_dev_commands`) because they
execute mutable repository code without network isolation; once granted for the
chat, they run via direct argv (`shell: false`) when the risk classifier returns
`low` (or when no classifier is configured on Codex Auto), and invalidate
immediately if the agent modifies a build/test manifest. High risk always
overrides session grants and requires fresh one-shot confirmation. Uncertain,
invalid, or unavailable risk assessments escalate to explicit confirmation in
interactive chats and fail closed in headless mode. Full access removes
discretionary prompts while retaining hard restrictions.

Use Activity for operator decisions. Bind one-time approval to the operation,
arguments, project and run. Verify `receipt.actorId` matches the initiating
human operator in secured mode before acknowledging or persisting any grant.
Missing, expired, mismatched, and declined decisions cannot authorize
execution. Keep raw tool inputs out of public Activity summaries.
The local Studio operator can answer an operator request without acquiring
verified human status. Secured mode requires a verified browser user with
answer permission.

Only explicitly saved exact bounded read-only shell commands can be reused
across chats (`tool_approvals` v2). Match the tenant, project, authenticated
user (`userId`), checkout, canonical directory and full command; legacy
ownerless records without `userId` are ignored fail-closed. Session grants
(`agent_session_approvals`) additionally bind to `sessionId` and
`accessProfile`, never transfer on `branch`, and never apply to delegated or
automation principals. Recheck eligibility before use. The project document
database stores grants outside the workspace files. A missing grant or
unavailable store leaves the selected policy in control.

Auto-cleared and saved shell commands execute via direct argv (`shell: false`)
with strict per-command allowlists (including `git` helper disabling flags) and
canonical `realpathSync` verification of path operands — never via `shell: true`.

### Context and usage

Show context by source, including per-file and tool estimates, distinguishing local estimates from provider-reported
usage. Cached input still occupies context. Preserve unknown cache usage when the provider supplies no cache
statistics. Support guided compaction with user instructions, a summary preview, before and after estimates and explicit acceptance,
and automatic compaction at a configured threshold. Keep original history and
record the summary and boundary. Branches reference their source turn and
continue independently, including after compaction.

Attribute each model call to main execution, a child task, a safety check or
compaction. Analytics aggregates those records without counting the same call
twice. Display unavailable usage and pricing as unknown. Provider prices take
precedence when supplied, with configured or built-in rates identified as
estimates.

## Existing implementation and gaps

- [Plan tool allowlist](../../plugins/agents/src/tools/config.ts) includes
  read-only exploration, delegation, plan writing and interaction tools.
  [Plan approval](../../plugins/agents/src/rest/handlers/approve-session-plan-handler.ts)
  persists approval. Version-bound approval and execution enforcement across
  all entry points still need verification.
- [ToolManager](../../plugins/agents/src/core/tools/tool-manager.ts) resolves
  tools and enforces pack permissions. [ToolGuard](../../plugins/agents/src/sdk/guard.ts)
  defines input and output checks. A unified mode policy, risk assessment and
  durable confirmation boundary remain to be established.
- [Context filtering](../../plugins/agents/src/core/middleware/builtin/context-filter-middleware.ts)
  preserves the initial prefix, truncates tool output and optionally summarizes
  dropped rounds. Its compaction is disabled by default and the middleware
  fails open. Guided preview, branching and source accounting require further
  work. Context filtering failure must never weaken tool authorization.
- [Platform pricing](../../core/platform/src/usage-pricing.ts) distinguishes
  provider, configured, built-in and unknown prices. The
  [LLM analytics wrapper](../../core/platform/src/wrappers/analytics-llm.ts)
  records token usage. Attribution across execution purposes and consistent
  presentation of missing provider cache data require verification.

## Boundaries

Agents owns routing, planning and context decisions. Platform contracts own
identity, authorization and shared interaction handling. Analytics owns
aggregation and presentation of recorded usage. Studio consumes shared
contracts and renders controls through the SDK. No model decision can grant
permissions beyond the caller's authority. The initial migration can use
ephemeral workers; durable domain ownership and recovery are addressed
separately by S-371.

## Consequences

The execution path must carry policy, identity and usage attribution through
delegation. Tests need deterministic providers to exercise escalation,
uncertainty, approval and compaction without paid calls. Planned cases do not
establish release readiness. See the [migration plan](../plans/2026-12-15-agent-migration.md)
for sequencing and [ADR-0056](./0056-activity-and-interactions.md) for shared
interaction ownership.
