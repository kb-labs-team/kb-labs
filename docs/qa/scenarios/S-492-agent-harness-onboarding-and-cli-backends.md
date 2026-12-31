---
id: S-492
title: Agents — Local CLI harness onboarding, verification and CLI backend parity
persona: solo-developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio, cli, api, agent]
---

## User value

As a developer I can detect my installed local CLI harness (starting with Codex CLI), explicitly verify and connect it to use my own subscription without API keys, persist my choice per ADR-0065, and get identical runner controls in Studio and CLI.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled.
- [ ] In `local` mode, a deterministic mock executable configured via `plugins.agents.backends.codex.binaryPath` (never invoke real external vendor binaries in tests).
- [ ] Separate runs for `local` and `secured` modes.

## Steps

| # | Action | Expected |
|---|---|---|
| S-492.1 | Open `/p/agent` in `local` mode with a detected `codex` binary and no saved `backends.defaultBackend` preference. Inspect the card before clicking any button. | `GET /v1/plugins/agents/backends` performs only passive PATH presence discovery (never runs `--version` per `S-413.4`). The card honestly states **Codex CLI detected** (never claims subscription is active before verification) and exposes **Verify & connect**, **Use Native (API)**, **Later** (session-only) and **Don't ask again** (durable). Unimplemented stubs (`gemini`, `agy`) are not rendered as clickable setup options. |
| S-492.2 | Click **Later**, reload `/p/agent`, then click **Don't ask again** and reload again. | **Later** hides the card only for the current browser session (`sessionStorage`) without mutating settings. **Don't ask again** persists `backends.onboardingDismissed: true` via revision-aware `PATCH /api/v1/plugins/settings` (`ADR-0065`, `expectedRevision`) and keeps the card hidden across reloads. Concurrent stale `expectedRevision` returns `409 KB_CONFIG_CONFLICT`. |
| S-492.3 | Click **Verify & connect** with the mock returning `needs_login`, then switch mock to `ready` and click **Check again**. | `POST /v1/plugins/agents/backends/codex/verify` runs under a bounded `10s` timeout without reading or storing vendor OAuth tokens. `needs_login` displays the exact login command (e.g. `codex login`) and **Check again**. `ready` persists `backends.defaultBackend: "codex"` via `ADR-0065` without switching away from `Ask` mode (`codex-interactive.ts`, `S-413.5`). |
| S-492.4 | Start a new chat and inspect the composer before sending. Trigger each blocker separately: missing binary, unauthenticated host login, untrusted folder, unsupported write approval, and exhausted quota. | Before sending, the UI clearly shows executor, project, effective permissions and authentication source (or `unknown`). Each blocker shows a distinct diagnostic and safe next step while preserving the unsent draft. No silent fallback to `Full access` or paid Native API occurs (`S-488.1`, `S-488.2`, `S-413.5`). |
| S-492.5 | Run `kb agent backends list --json`, `kb agent backends verify codex --json`, and `kb agent run --task="Read package.json" --tool-policy=ask` with and without `--backend=codex`. | CLI exposes the same passive discovery and explicit verification statuses as Studio. When `--backend` is omitted, CLI resolves precedence as: explicit flag → `ADR-0065` `user` default (`backends.defaultBackend`) → project policy / `native`. Automation principals never inherit a user's personal default backend (`ADR-0065:83–96`). |
| S-492.6 | Repeat `GET /v1/plugins/agents/backends`, `POST /v1/plugins/agents/backends/codex/verify`, `kb agent backends list --json`, and `kb agent run --backend=codex` in `secured` mode and with a `kbl_pat_*` token in `local` mode. | `secured` mode exposes only `native` and never probes host PATH (`S-413.4`). `POST /backends/codex/verify` fails closed with `403` in `secured` mode and for non-human `kbl_pat_*` callers in `local` mode. No onboarding card appears in `secured` mode. |
| S-492.7 | Select `Codex` in one chat while another chat stays on `Native`, reopen both chats, and inspect `GET /v1/plugins/agents/workspace-context`. | Per-chat runner choice overrides the user default (`explicit chat choice → user default → project policy/'native'`). `workspace-context` reports `git.branch`, `dirtyFiles`, `instructionsCount`, `enabledSkillsCount`, `mcpServers`, `llmReady` and `defaultBackend` without secrets or absolute host paths. |
| S-492.8 | With both a verified `codex` binary and a configured Native LLM API key present, start Chat A on `Codex` and Chat B on `Native`, then switch the user default between `Codex` and `Native` in Agent settings. | Both runners remain independently usable per chat. Switching the user default affects only new chats without mutating existing chats' runner bindings or leaking API keys into the CLI runner process. |
| S-492.9 | Configure the mock binary to hang past `10s` and click **Verify & connect**; then rapidly double-click **Check again** while a `needs_login` check is in flight; finally complete login externally, return to the tab, and click **Check again**. | Timeout terminates cleanly at `<= 10s` with typed `KB_BACKEND_VERIFY_TIMEOUT` and an actionable retry hint (no hung spinner or zombie child process). Concurrent double-click is deduplicated/disabled while in-flight (one request, no duplicate settings patch). Returning from external terminal login and clicking **Check again** transitions cleanly to `ready`. |
| S-492.10 | Set `backends.defaultBackend: "codex"` in Project A (`scope: "user"`), switch to Project B where `backends.defaultBackend` is unset (or project policy restricts runner), and inspect the composer and Agent settings. | Project A and Project B settings stay strictly isolated by project scope (`ADR-0065`). The composer accurately reflects the active project's effective runner and policy source without silently carrying over Project A's choice, and `workspace-context` updates immediately on project switch. |
| S-492.11 | Compare composer controls when `Codex` vs `Native` is active, both idle and mid-run. | Controls unsupported by the active runner (such as model-specific reasoning effort or mid-run `Correct` if the CLI runner supports only `Queue` and `Stop`) are hidden or explicitly disabled with a localized tooltip — never shown as broken no-op buttons. |
| S-492.12 | Open Agent Settings → **Runners** in `local` mode, click **Verify** on a non-default CLI runner, then explicitly click **Use as default**, change default model/effort, reset onboarding visibility, and repeat in `secured` mode. | **Verify** checks readiness only without silently changing `backends.defaultBackend`; **Use as default** persists revision-aware user-layer project defaults (`ADR-0065`) affecting new chats only and surfaces `409 KB_CONFIG_CONFLICT` on stale revision; resetting onboarding restores banner eligibility (`onboardingDismissed: false` and clears session `Later`) without erasing runner preferences; `secured` mode fails closed (Native-only, no local CLI controls). |

## References

- [ADR-0065](../../adr/0065-execution-scoped-plugin-settings-and-user-preferences.md)
- [ADR-0075](../../adr/0075-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-413](./S-413-external-mcp-connect-and-cli-backends.md), [S-488](./S-488-agent-platform-outcomes.md)
