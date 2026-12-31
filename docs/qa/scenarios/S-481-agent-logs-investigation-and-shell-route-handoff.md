---
id: S-481
title: Agents — Logs investigation and zero-coupling Shell URL handoff
persona: developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio, cli, agent]
---

## User value

As an on-call developer I can jump from any Studio page (such as a failed workflow run or Logs view) into a fresh agent draft using only the current route URL — without coupling domain plugins to Agents — and inspect scoped log evidence linking straight back to `/observability/logs`.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled and seeded warning/error log entries across two projects.
- [ ] A second user lacking `project-log-summary:read` in `secured` mode.

## Steps

| # | Action | Expected |
|---|---|---|
| S-481.1 | Ask the agent why a workflow failed during a specific UTC window (`S-468.9`). Inspect the `LogSummaryCard` (`UIOutput` + relative link). | Card displays UTC interval, warning/error/fatal counts (`tabular-nums`), top sources and completeness with zero cross-project data and zero raw secrets. Clicking **Open in Logs** navigates via SPA to `/observability/logs` with the matching filter and time window. |
| S-481.2 | Repeat the query as a user without `project-log-summary:read`. | Tool fails closed with `403` and the chat renders a data-free denied state disclosing zero counts, sources, timestamps or project names. |
| S-481.3 | Type an unsent draft in `/p/agent`. Navigate to `/p/workflows/runs/:id` or `/observability/logs?source=worker` (note zero agent-specific code inside those pages). Trigger the optional Studio Shell action (`⌘K` / header shortcut) to open a chat for the current route. Cancel, then return to `/p/agent`. | Only the current relative URL is seeded into a new draft without auto-running. The route context is visibly separated from user instructions as untrusted external reference (`ADR-0072:229`). Existing unsent draft is preserved intact, cancellation restores it untouched, and a back control returns to the originating page. |
| S-481.4 | Run `kb agent run --tool-policy=ask --task="Summarize errors from the last 30 minutes for source worker"` from CLI in the same project. | CLI invokes the same scoped summary tool under identical permissions and returns the matching UTC bounds, counts and sources without leaking the second project's logs. |
| S-481.5 | Query logs for (a) a UTC window with zero matching warnings/errors, (b) a high-volume window hitting summary truncation limits, and (c) a user lacking `project-log-summary:read`. | Zero-match renders an explicit "No matching errors in window" state with exact UTC bounds. Truncated windows display a completeness warning (`truncated: true`, sample/total count). Denied requests render a strictly data-free `403` notice distinct from empty results (`S-468.9`). |
| S-481.6 | Trigger the Studio Shell URL handoff via `⌘K` from `/p/workflows/runs/:id` and via header shortcut from `/observability/logs?source=worker&level=error` while another agent chat is actively running in the background. | Handoff opens a brand-new draft seeded only with the validated relative URL (never interrupts or appends into the running chat), preserves any existing unsent draft in the previous chat, strips/rejects untrusted query fragments that attempt prompt injection, and leaves zero agent-specific imports inside Workflows or Observability bundles. |

## References

- [ADR-0072](../../adr/0072-visual-workflow-studio.md)
- [ADR-0073](../../adr/0073-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-374](./S-374-agent-project-settings.md), [S-468](./S-468-agent-platform-outcomes.md)
