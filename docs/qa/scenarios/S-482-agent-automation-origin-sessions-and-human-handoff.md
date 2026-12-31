---
id: S-482
title: Agents — Automation-origin sessions, four principals and linked human handoff
persona: developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio, cli, api, agent]
---

## User value

As a developer or operator I can find agent sessions created by workflows, triggers, or the CLI inside one `Sessions Hub`, inspect their evidence, and continue them in a linked interactive chat under my own authority without mutating the original automation's grant or audit trail.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled.
- [ ] A workflow/trigger configured with an `AutomationGrant` (`ADR-0071`), a scoped `kbl_pat_*` token, and a `kbl_app_*` ingress app.

## Steps

| # | Action | Expected |
|---|---|---|
| S-482.1 | Trigger a workflow/event automation run (`AutomationPrincipal`), run a CLI task via `kbl_pat_*` (`kb agent run`), and attempt to start an interactive agent chat directly using a `kbl_app_*` ingress token. | Automation creates a session with server-derived `origin.kind: "workflow" | "trigger"`. CLI creates `origin.kind: "cli"`. `kbl_app_*` is restricted to event ingestion (`ADR-0071:85–91`) and rejected (`403`) on direct interactive chat creation. |
| S-482.2 | Open `/p/agent`, select the `Automations` filter, and open the workflow/trigger-originated session. Click **Continue in chat** and send a follow-up prompt. | Clicking **Continue in chat** creates a **new linked interactive conversation** (`parentSessionId`, `origin.kind: "studio"`) running under the human operator's authority. The original automation session, `AutomationPrincipal`, `AutomationGrant`, run outcome and audit history remain immutable. |
| S-482.3 | Open the `origin.kind: "cli"` session created by `kb agent run` in Studio, inspect its tool decisions and shared project context, and approve a pending `ask` confirmation via Studio Activity Center. | Studio and CLI share identical `AGENTS.md`, enabled skills, command permissions and Activity approvals. The approval unblocks the CLI run exactly once and records the human operator decision. |
| S-482.4 | Configure a personal `backends.defaultBackend: "codex"` (`ADR-0065`) in `local` mode, then execute an automation-originated workflow run. | The automation principal ignores the user's personal `defaultBackend` override (`ADR-0065:83–96`) and executes solely under project/automation configuration. |
| S-482.5 | After clicking **Continue in chat** from a `workflow`/`trigger` session, inspect the newly created `origin: "studio"` session header and reload both sessions. | The child session displays a compact provenance pill (`Continued from workflow/trigger <label>`) linking back to the immutable parent automation session. The parent session shows a read-only link to the follow-up chat without altering its own status, `AutomationGrant`, or audit events. |
| S-482.6 | Start `kb agent run --task="Refactor helper" --tool-policy=ask --session-id <S>` in terminal, observe live streaming turns and pending `ToolApproval` in Studio `/p/agent?session=<S>`, approve in Studio, wait for completion, then continue with `kb agent run --session-id <S> --task="Run tests"`. | Studio streams the CLI run in real time without duplicate turns, the approval unblocks the CLI run once, and the second CLI turn appends cleanly to the same `origin: "cli"` session visible in Studio on reload. |

## References

- [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [ADR-0065](../../adr/0065-execution-scoped-plugin-settings-and-user-preferences.md)
- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0073](../../adr/0073-agent-ecosystem-surfaces-and-harness-onboarding.md)
