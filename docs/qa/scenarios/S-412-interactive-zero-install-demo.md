---
id: S-412
title: Interactive zero-install browser demo with simulated Studio, Gateway, and release gate
persona: developer
area: demo
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## Goal

A prospective developer opens `/demo` in a browser with no installation, no account, and no API keys, and completes four short simulated scenarios covering plugin authoring and sharing (`kb.plugin/3` + `kb.share-package/1`), scoped agent PAT enforcement (`kbl_pat_*` + `403 KB_AUTH_FORBIDDEN`), single-line Gateway provider switching (`APP_ID` + `kbl_app_*`), and a release dry-run paused at an Activity Center approval gate. Every screen clearly marks the environment as simulated, supports `?case=<id>` deep links and instant reset, makes zero external backend calls, and records anonymized funnel events through `/api/events`.

## Prerequisites

- [ ] Browser can load `sites/web` route `/[locale]/demo` (and optional Phase 2 standalone `demo.<domain>` wrapper) with JavaScript enabled, including Safari Private mode and strict iframe contexts where Service Workers may be unavailable.
- [ ] Zero real credentials, API keys, `.env` values, email addresses, or live backend endpoints are configured or contacted.
- [ ] Simulated state lives in an in-memory, deterministic `DemoScenarioStore` with reset support and synthetic fixtures only.

## Steps

| # | Action | Expected |
|---|---|---|
| S-412.1 | Open `/demo?case=plugin-builder` (Hero case, ~60s). Pick starter prompt chip **"Build Jira/Release Summary plugin"**. Wait for the agent to draft the `kb.plugin/3` manifest. Review declared permissions (`network: api.atlassian.com`, `env: JIRA_TOKEN` marked as withheld from the raw prompt). Click **Approve**. In the simulated Studio sidebar, open the new plugin tab and click **Share**. | The drafted manifest uses `schema: "kb.plugin/3"` and declares `network.fetch: api.atlassian.com` and `env: JIRA_TOKEN`, while showing that the secret value itself is never placed into the prompt. Before approval, the plugin tab does not appear in the sidebar. After clicking **Approve**, simulated `GET /api/v1/projects/:projectId/rest/studio/registry` updates (with SSE `registry` event semantics) and the plugin tab appears live in the sidebar. Clicking **Share** opens the two-click Share view with a copyable CLI command (`kb marketplace install @acme/jira-release-summary@0.1.0`) and sanitized `kb.share-package/1` JSON containing only allowlisted fields (`schema`, `id`, `version`, `kind`, `scope`, `capabilities`) with no tokens, `.env` values, or host paths. |
| S-412.2 | Open `/demo?case=scoped-pat` (Security case, ~30s). Create or select a simulated agent PAT (`kbl_pat_*`) scoped to `@kb-labs/mind` and `@kb-labs/review` permissions. Trigger the allowed review call, then trigger the out-of-scope deploy/write call. | Simulated `POST /auth/tokens` returns a synthetic `kbl_pat_*` token (masked after creation, with `allowedProjectIds` and `allowedPermissions` matching the selection). The allowed review call succeeds (`200 OK`) and logs an `allow` decision in the audit stream. The out-of-scope deploy/write call is blocked with HTTP `403`, catalog error envelope `code: "KB_AUTH_FORBIDDEN"`, `details.permission` naming the denied permission, a human-readable reason, and a matching `deny` audit log entry showing the token ID and scope mismatch. |
| S-412.3 | Open `/demo?case=gateway-app` (Gateway `APP_ID` case, ~30s). Create or select a Platform App (`APP_ID` + synthetic `kbl_app_*` token via simulated `POST /auth/apps`). Observe three simulated services routing LLM, vector, and analytics calls through the Gateway. Edit one config line (`openai` → `anthropic` or `sqlite` → `qdrant`) and apply. | All three services route requests through Gateway endpoints (`POST /api/v1/llm/chat/completions` and `POST /platform/v1/:adapter/:method`) authenticated with the same synthetic `kbl_app_*` principal. After changing one config line and applying, the simulated platform config snapshot (`GET /api/v1/admin/platform/config`) reflects the new provider and all three services visibly switch routing badges/logs to the new backend (`anthropic` or `qdrant`) with zero edits shown in any service's code panel. |
| S-412.4 | Open `/demo?case=release-gate` (Release Gate case, ~45s). Start a release dry-run in an isolated git worktree. Inspect the generated diff and changelog preview. Wait for the run to pause at the Activity Center approval gate. Click **Approve** (or optionally test **Reject** to observe halted state) and wait for completion. | The run progresses via simulated workflow events (`GET /api/v1/projects/:projectId/workflow/runs/:runId/events`) and creates a pending interaction in Activity Center (`POST /api/v1/activity/:operation`). Before approval, release publish/apply does not execute and the gate clearly pauses with diff, changelog, and target branch summary. Clicking **Approve** submits the resolution (`POST /api/v1/projects/:projectId/workflow/runs/:runId/approvals/resolve` and/or `activity.interaction.answer`), completes the dry-run, and displays a trace summary with step durations, event sequence, and synthetic token cost breakdown. |
| S-412.5 | Across all four cases (`plugin-builder`, `scoped-pat`, `gateway-app`, `release-gate`), inspect the persistent environment indicator, use **Reset**, navigate directly via `?case=<id>`, monitor browser network requests, and trigger funnel actions. | A persistent, visible banner remains rendered on every step stating **"Simulated environment · run locally in 2 min with `kb-create`"**. Clicking **Reset** immediately restores the active case (or all cases) to its initial clean state with zero leftover tokens, approvals, or logs, and completes locally in memory. Reloading with `?case=plugin-builder`, `?case=scoped-pat`, `?case=gateway-app`, or `?case=release-gate` opens that exact case directly; unknown values fall back to `plugin-builder`. Zero requests are sent to external APIs, LLM providers, or real Gateway hosts. Anonymized funnel events are queued through first-party `POST /api/events` with exact event names: `demo_case_selected`, `demo_step_completed`, `demo_approve_clicked`, and `demo_install_cta_clicked` (only allowlisted tags; no prompt text, tokens, cookies, IP, or PII). |

## Notes

- **Phase 1 analytics tag mapping:** `sites/web/apps/web/app/api/events/route.ts` currently enforces `EVENT_TYPE_RE = /^[a-z0-9_]{1,48}$/` (all four `demo_*` event names already pass) and restricts tags to `ALLOWED_TAG_KEYS`. Without changing `route.ts`, existing keys (`location`, `action`, `meta`, `elapsed_ms`, `label`) can carry demo metadata. For cleaner dashboards, add `demo_case`, `demo_step`, `demo_outcome`, and `demo_duration_ms` to `ALLOWED_TAG_KEYS` when implementing Phase 1.
- **No Service Worker requirement in Phase 1:** Core scenarios run over pure in-memory mock transport so Safari Private mode and restricted iframes never degrade. Phase 2 may mount the exact same `DemoScenarioStore` behind MSW handlers wrapping `@kb-labs/studio-app` on `demo.<domain>`.
- **Honest simulation rule:** Every synthetic identifier uses clearly fake prefixes (`demo_pat_`, `demo_app_`, `example.invalid` where URLs appear in sample payloads, never real keys or user emails).
