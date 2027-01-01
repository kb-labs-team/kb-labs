---
id: S-413
title: Agents — External MCP Connect, thread access profiles, and local CLI backends
persona: solo-developer
area: agents
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [cli, studio, api, agent]
---

## User value

As a developer I can connect my preferred external coding agent to a KB Labs project over MCP, bound KB Labs agent threads to an enforceable access profile, and optionally run an allowlisted local CLI vendor backend inside KB Labs while preserving security boundaries.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled.
- [ ] For `S-413.2` secured flow, a signed-in human browser session.
- [ ] For `S-413.4`, a deterministic mock CLI executable configured via `plugins.agents.backends.codex.binaryPath` (tests never invoke real external vendor binaries).

## Steps

| # | Action | Expected |
|---|---|---|
| S-413.1 | Run `kb mcp config <client> --json` for each of `claude`, `codex`, `gemini`, `agy`, and `cursor` in both local and secured modes | Each client returns its exact native config format, `configPathHint`, `url`, `auth`, and (for CLI clients `claude`, `codex`, `gemini`, `agy`) a safe single-quoted 1-liner `command` with no shell expansion of secret values in argv. By default (when `localMcpAuth` is `'required'` or in secured mode), snippets emit client-appropriate `${KB_MCP_TOKEN}` / `KB_MCP_TOKEN` references; `--no-auth` omits Authorization headers when optional local MCP is configured. |
| S-413.2 | In Studio, open Platform settings → MCP servers → Connect external agent (`/admin/platform/mcp?tab=connect`) via the sidebar or the shortcut from Agent settings / `/p/agent` empty state without altering built-in MCP activation (`S-374.9`); switch among clients, copy config/command (with clipboard fallback), and in either local (as verified local operator) or secured mode (as signed-in human) mint a project-scoped PAT using a role snapshot (`role:<id>`), explicit permissions, or `all` | Config and 1-liner commands match `S-413.1` with proper Authorization references. The `S-374.9` built-in KB Labs MCP confirmation dialog remains unchanged. Plugins never read `kb_csrf` cookies or call `/api/auth/*` directly. Creating a token calls `POST /auth/tokens` with `allowedProjectIds: [projectId]`, selected `profile` (`role:<id>` or `all`) or `allowedPermissions`, and `purpose: "mcp"`, reveals the secret once, and never persists it in browser storage or project settings. |
| S-413.3 | Start a thread with `accessProfileId` (`all`, `read-only`, `dev`; default `all`). Tamper with or delete `controls.json`, attempt direct mutating tool calls in `full` mode under `read-only`, attempt `read-only → thread_send → all`, queue a message, branch the thread, execute a saved plan, invoke `activePacks({ securedMode: true })` with stripped env, query `thread-service` with mismatched `tenantId`, and invoke CLI `agent run --approve` as a non-human API token | Authoritative thread profile is stored outside the repository checkout; modifying or deleting `controls.json` cannot widen permissions, and `POST /run` cannot widen an existing thread's profile (`403 KB_AUTH_FORBIDDEN`). `read-only` denies mutating tools and non-read-only MCP tools even in `full` mode and blocks `thread_send`. `dev` preserves ceiling through `thread_send`, queue, `branch`, and plan execution. `activePacks({ securedMode: true })` blocks `stdio` and private/loopback targets even with stripped env (`S-384.1`). `thread-service` enforces `tenantId` isolation. Non-human `agent run --approve` fails closed with `KB_AUTH_FORBIDDEN`. |
| S-413.4 | Configure `plugins.agents.backends.codex` with a deterministic mock CLI script. Inspect `GET /v1/plugins/agents/backends` and run tasks in secured mode (including stripped env), local `plan`/`read-only`, local `execute` under `ask`/`auto`/`full`, streaming with a `kbl_pat_*` secret split across stdout chunks, `requestStop()`, and `resume` across matching vs changed `workingDir` and after `branch` | Secured mode exposes only `native` and rejects CLI execution with `403 KB_AUTH_FORBIDDEN` before any spawn (no env override). Local mode uses a positive env allowlist (no `KB_*`, `GATEWAY_*`, provider keys, or loader injection vars), never runs `--version` during discovery, and never passes the prompt in `argv`. `plan`/`read-only` runs with `--sandbox read-only` and streams normalized `AgentEvent`s with split secrets redacted. Headless `exec` fails closed before spawn for `ask` and `auto` (`KB_AUTH_FORBIDDEN`). Studio can run `ask` and `auto` through the isolated tool bridge in S-413.5; `execute` under `full` runs with `--sandbox workspace-write`. `requestStop()` terminates the process group cleanly. `vendorSessionId` resumes only when tenant, project, user, vendor, workspace, canonical cwd, and profile match; it resets on `workingDir` change and is never copied on `branch`. |
| S-413.5 | In a local Studio thread choose Codex and Ask (and repeat under Auto); verify `Dev` profile ceiling separately via `accessProfileId: 'dev'` API/CLI threads (`S-413.3`). Request a file edit and a build. Decline a write, approve a separate write and then stop during another prompt. Repeat with an expired prompt, an incompatible CLI, an unknown tool, and a secured host. | Codex runs an isolated App Server turn with only selected KB Labs tools. Under `dev`, `plugin_propose_enable` is excluded from discovery. Connecting a newly built local plugin stays a separate Studio decision. Each edit and command uses the native tool policy and Activity confirmation bound to this run (`Ask` prompts per operation or via explicit session grants; `Auto` runs Tier 0 automatically, asks once for session test/build trust, and records safety-classifier usage per `S-369.3` when configured). Decline, expiry, cancellation and unsupported protocol do not execute the pending change. No automatic fallback to Full or paid native inference. An approved file write appears in the chat change history with the same snapshot as a native write. A declined write produces no snapshot. Accepting one operation grants no activation rights. A secured host rejects the runner before spawn. |
| S-413.6 | In a local Codex session with `accessProfileId: 'dev'` and Ask (`S-413.3`), enable one project MCP operation, leave a second unselected and request the first. Approve once, then decline a fresh call. Revoke the grant while a third decision is pending. Repeat in another checkout. | The isolated App Server receives selected definitions without connection details or credentials. The host checks the same registered pack and permission as Native. Only the approved call with a current grant reaches the server. Decline, revocation and an unselected operation cannot produce a successful turn. The other checkout receives no project operations. |

## References

- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)
- [ADR-0052](../../adr/0052-platform-owned-project-plugin-settings.md)
- [ADR-0058](../../adr/0058-agent-execution-policy.md)
- [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md)
- [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [S-103](./S-103-api-tokens-for-agents-and-ci.md), [S-253](./S-253-mcp-token-agent-session.md), [S-374](./S-374-agent-project-settings.md), [S-384](./S-384-agent-mcp-ipc-and-secret-boundaries.md)
