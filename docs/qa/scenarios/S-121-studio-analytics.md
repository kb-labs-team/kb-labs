---
id: S-121
title: Studio — Inspect analytics and filter measured usage
persona: solo-developer
area: studio
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio]
---

## Goal

Review tracked product events and LLM/embeddings usage in Studio, then narrow a metric to the desired period and model. Adapter operation telemetry for cache, storage, and vector store is not presented as product analytics.

## Prerequisites

- [ ] For S-121.1–S-121.5, configure analytics and seed events from two sources/types plus LLM usage for at least two models on distinct dates.
- [ ] For S-121.8, configure an analytics adapter that does not implement aggregate stats.
- [ ] For S-121.1–S-121.5, seed LLM and embeddings usage events for at least two models on distinct dates.
- For S-121.6 and S-020.6, install and enable Analytics for the selected project after a fresh install. S-121.6 uses the installed SQLite analytics default and needs no analytics adapter configuration.

## Steps

| # | Action | Expected |
|---|--------|----------|
| S-121.1 | Open `/p/analytics/overview` | Overview shows Total Events, Event Types, Sources, and Actors from the analytics adapter, plus usage cards for LLM and Embeddings. It shows event types newly observed in the last 7 UTC days against the preceding 7 days and has no cache, storage, or vector-store cards. |
| S-121.2 | Open `/p/analytics/events` and choose one event type and source represented in the fixture | The event table contains only matching rows and each row shows its type, timestamp, source, and actor when present. |
| S-121.3 | Open `/p/analytics/llm` and choose `Last 7 days` | Request and cost metrics use events within the selected date range, the page displays its date-range control, and Usage by Model lists each model with its measured usage. |
| S-121.4 | On the LLM Usage page, select one model in the model filter | The Daily Usage Trend chart reflects only the selected model; clearing the filter restores all models for the selected date range. |
| S-121.5 | Open an event row | The event detail drawer shows its exact event type, time, source product/version, actor when present, and event payload. |
| S-121.6 | Open Analytics on a fresh install using the installed SQLite analytics default | The project Analytics plugin overview displays measured aggregate stats from the installed SQLite adapter. The stats response declares `persistence.kind: durable`; Studio shows no volatility notice. |
| S-121.7 | Open `/analytics/overview`, `/analytics/cache`, `/analytics/storage`, and `/analytics/vectorstore` directly | Each retired path is not found; Studio does not show an empty usage page or redirect to another analytics view. |
| S-121.8 | Open /p/analytics/overview when the configured analytics adapter cannot read aggregate statistics | The project Analytics plugin displays catalogued error `KB_ANALYTICS_STATS_UNSUPPORTED` and its configuration hint; it does not present an empty chart as measured zero usage. |
| S-121.9 | Enable the Analytics plugin for a project. With priced completion and tool calls, one unpriced stream and an unknown model, open /p/analytics/llm, choose 7 days and compare the same UTC window in the report CLI command, REST and discovered MCP tool. Select one model. | All clients return the same daily estimates, per-model contributions and priced call count. Unknown pricing and streams without cost lower coverage. Comparison is unavailable for incomplete estimates. Filtering changes spend, coverage and trend together. For a model without priced calls the trend shows daily calls and spend remains unavailable with one explanation. Without any calls in one period, model changes are unavailable. The current UTC day is marked in progress. Studio groups the summary and daily chart together, with a separate keyboard-accessible Spend by model table using standard Studio kit controls. Human CLI output starts with estimated spend and priced call coverage. JSON retains the complete report. No event payload is returned. |
| S-121.10 | Request daily spend from a publishing-only plugin, then from a plugin allowed to aggregate selected completion types. Request another event type, an unrestricted field or an oversized window. | Only declared aggregate reads within 62 UTC days succeed in process and in sandbox. Publishing alone grants no event or aggregate reads. Disabling the reporting plugin leaves event collection active. |
| S-121.11 | With a secured project, request the Analytics report through REST and MCP as callers with and without `analytics:read`. Repeat in local mode. | The permitted caller receives the report and sees the MCP tool. The caller without the grant cannot read aggregates and does not discover or invoke the tool. Local mode permits the local operator. |
| S-121.12 | Open the AI spend chart with data, hover a column, and switch between light and dark themes without reloading. | Both axis labels, grid lines, and the tooltip remain readable in each theme. The chart keeps its data and the colors update with the theme. |
| S-121.13 | Complete LLM and embedding requests with provider-reported costs, configured rates, built-in rates and an unknown model. Inspect their usage events and spend reports. | Provider costs, including zero, take precedence over configured rates, followed by built-in rates. Unknown prices remain unpriced and reduce coverage. Events retain token usage and pricing provenance. |
| S-121.14 | Enable Analytics for a project. Open the Overview, Events, AI spend and Embeddings pages from its Studio menu. Request the same embedding window with `kb analytics report show --resource embeddings --json` and `/api/v1/projects/{projectId}/rest/plugins/analytics/report?resource=embeddings`. | The four pages retain the selected project and show its measured data. Embedding reports count individual and batch completion events, tokens, priced calls and estimated spend. CLI, REST and MCP agree for the same UTC window and model. Overview and event browsing use the project's analytics adapter and surface unsupported reads explicitly. |
| S-121.15 | Request project analytics events, statistics and daily type totals from plugins with different declared read grants and caller permissions. | Only declared project reads with caller `analytics:read` or `*` succeed. Event payloads are omitted unless the plugin declares payload access and the caller also has `analytics:payload` or `*`. Daily type totals reject windows over 62 UTC days. The same restrictions apply across process boundaries. |
| S-121.16 | Open `/p/analytics/events` with long event types, sources and an event payload containing a long user-agent string. Select the type and source, then open the event. Resize the viewport. | Filters remain readable and usable at wide and narrow widths, date controls stay paired when space allows, and Clear filters remains available. The detail drawer keeps its labels and values visible. Long JSON and unbroken identifiers wrap or scroll within their own content without horizontally scrolling the drawer. |

## Removed views

The cache, storage, and vector-store usage pages and their overview cards were removed because their data was raw adapter operation telemetry, not product analytics. Their former routes are intentionally absent; S-121.7 keeps that clean-break behavior explicit. LLM and embeddings usage views remain supported.
