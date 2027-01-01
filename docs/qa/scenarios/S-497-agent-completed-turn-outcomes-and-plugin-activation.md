---
id: S-497
title: Agents — Completed-turn outcomes, plugin activation and adapter verification
persona: plugin-developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio, cli, agent]
---

## User value

As a plugin or adapter author I can trust that outcomes built by the agent (via either MCP or plain filesystem/shell tools) are backed by authoritative completed-turn evidence, explicitly reviewed before activation, and verified against real consumers.

## Prerequisites

- [ ] A registered local project with `@kb-labs/agents` enabled.
- [ ] A second isolated project to confirm zero cross-project leakage.

## Steps

| # | Action | Expected |
|---|---|---|
| S-497.1 | Ask the agent (in both Native and Codex Ask) to build a local plugin under `.kb/plugins/<slug>`. Disconnect and reconnect before completion, then inspect the completed turn. | Terminal reconciliation guarantees an older `runId` never overwrites a newer terminal outcome (`S-488.11`). Authoritative `CompletedTurnEvidence` records `projectId`, `sessionId`, `runId`, `turnId`, `workspaceMode`, timestamps, exit codes and artifact digests with a stable `outcomeId`. |
| S-497.2 | Dismiss the `PluginActivationCard` offer (preserving `LocalPluginOffer` parity until Wave 4), reopen the chat, edit a source file after build, rebuild, and click **Connect plugin**. | All `S-488.12–14` invariants hold: dismiss makes no changes; post-build source edits (except standalone `README`) invalidate the review; symlink escape, worktree or nested `cwd` cannot offer activation; explicit click links and grants project-only trust; **Open plugin** appears only after the page is registered in the active project. |
| S-497.3 | Repeat plugin activation in `secured` mode. | No local trust/link activation card is rendered; `SurfaceFallbackCard` shows a data-free unavailable notice, and activation remains gated by secured Marketplace/admin flows. |
| S-497.4 | Ask the agent to author a local adapter returning a deterministic marker. Review `AdapterSetupCard` (`staged` vs `active`), decline once, then bind and verify via a real consumer (`S-488.8`), and restore the prior binding. | `AdapterSetupCard` clearly distinguishes **staged** from **active** configuration (`ADR-0066:41–46`) without triggering an implicit host restart. Decline leaves prior binding intact. Real consumer returns the marker only while bound, and the second project remains untouched. |
| S-497.5 | Build and verify the plugin/adapter from CLI (`kb agent run --tool-policy=ask`) and reopen the resulting `origin: "cli"` session in Studio. | CLI runs enforce the same verification evidence and confirmation boundaries. Opening the CLI session in Studio shows the same reviewed outcome without auto-activating anything. |
| S-497.6 | Trigger Turn 1 (building Plugin A) and immediately queue/start Turn 2 (editing/rebuilding Plugin A) while dropping and reconnecting the WebSocket. | `CompletedTurnEvidence` reconciles monotonically by `(sessionId, turnId, runId)` so Turn 1's late event never overwrites Turn 2's `outcomeId`, artifact digest, or activation card state (`S-488.11`). Dismissing Turn 1's stale card does not suppress Turn 2's new `outcomeId`. |
| S-497.7 | Have the agent build a plugin inside (a) an `Isolated worktree`, (b) a directory containing a symlink escaping the project root, and (c) a nested subdirectory outside `.kb/plugins/<slug>`. | None of the three renders an active **Connect plugin** button (`S-488.12–14`). Each explains why direct local activation is blocked and offers safe next steps (apply worktree first or move into `.kb/plugins/<slug>`). |

## References

- [ADR-0066](../../adr/0066-staged-adapter-config-and-async-host-restart.md)
- [ADR-0075](../../adr/0075-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-488](./S-488-agent-platform-outcomes.md)
