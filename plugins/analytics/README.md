# Analytics plugin

Enable Analytics for a project to inspect its measured events and AI usage in Studio. The plugin reads project analytics collected by the platform.

## Studio

Open **Apps → Analytics** in the selected project. Overview shows adapter statistics and recent usage. Events supports type, source, actor and date filters. Open a row to inspect its payload. AI spend and Embeddings show daily usage, pricing coverage and a model breakdown for the selected period.

Overview compares the last seven UTC calendar days with the preceding seven days. A new event type has no events in the preceding period. The current UTC day is still in progress. The configured adapter must support the requested reads.

## CLI and MCP

Show the project overview or browse event summaries.

```bash
pnpm -s kb analytics overview show --json
pnpm -s kb analytics events list --type llm.completion.completed --limit 50 --json
```

Events accepts type, source, actor, date and pagination filters. CLI and MCP return summaries without event payloads.

Show the last seven UTC calendar days of LLM usage.

```bash
pnpm -s kb analytics report show --json
```

Select embeddings, a closed period and one model.

```bash
pnpm -s kb analytics report show --resource embeddings --days 7 --end-date 2026-12-15 --model journey-mock-model --json
```

The resource is `llm` by default. Days must be between 1 and 31, and the end date is inclusive. Reports include current and previous totals, daily estimates, model breakdowns and pricing coverage. Calls without known pricing reduce coverage. Estimates may differ from invoices. Comparisons are unavailable when pricing is incomplete.

MCP discovers read-only tools for overview, events and `kb-labs-analytics__analytics_report_show`. Report arguments include `resource`, `days`, `end-date` and `model`. The plugin must be enabled for the project and the caller must have analytics read access.

## REST

The project endpoint is `/api/v1/projects/{projectId}/rest/plugins/analytics`, where `projectId` is the selected project's ID. For example, append one of these paths and queries to that endpoint.

```text
/report?resource=embeddings&days=7&endDate=2026-12-15
/overview
/events?type=llm.completion.completed&source=studio&limit=50
```

Event lists omit payloads. To retrieve a selected event, repeat the same filters and pagination with its `detailId`. Event pages are limited to 100 rows.
