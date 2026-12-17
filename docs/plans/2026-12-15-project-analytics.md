# Analytics as a KB Labs plugin

Architecture proposal and gap audit · 2026-12-15 · First implementation in progress

A developer should be able to answer “What did this project consume, what changed, and where should I look next?” without knowing which adapters the installation uses. A project total cannot answer “How much did I personally spend?” without reliable actor attribution.

## Implementation status

The first slice covers project LLM spend in the Analytics plugin and user pins for all contributed apps. See S-121.9–10 and S-362.10. The host currently accepts daily model aggregates for three measures over at most 62 days. A report compares two windows of up to 31 days. Earlier events without explicit pricing metadata contribute to calls and recorded tokens only.

The resource reports, event history, retention evidence and actor attribution below remain planned. Existing Studio analytics pages remain available during this transition.

## Recommendation

Ship `@kb-labs/analytics` as a standard, independently disableable plugin. One report implementation serves humans and agents. Keep collection active even when nobody has installed a reporting UI. The plugin needs no daemon, private database, special token or direct access to provider credentials.

```text
Studio remote ── plugin REST ──┐
CLI ──────────── command ──────┤
MCP ──────────── same command ─┼─ Analytics plugin · report, compare, explain changes
SDK caller ───── invocation ───┘                 │
                                    governed project reads
                                      ┌─────────┴─────────┐
                              product analytics      resource metrics (later)
                                      ↑                   ↑
                               product events        runtime measurements
```

| Owner | Contract and responsibility | Works with Analytics disabled |
| --- | --- | --- |
| Platform | Collect events, retain and isolate data, authorize reads, expose bounded filter, group, bucket, count, sum, min and max operations with completeness metadata. | Yes, including other authorized consumers. |
| Provider and runtime | Record actual usage, provider, model, currency, rate provenance and stable operation identity when available. Instrument each physical request once. | Yes. A publisher never imports the reporting plugin. |
| Analytics plugin | Define report semantics, pricing coverage, comparisons, attribution, event classification, budget policy and chart choices. Keep all report functions independent of transport. | No. Existing records stay with the platform. |
| Studio shell | Discover authorized pages and menus, supply project context and theme, unload pages on invalidation. | Yes. No imports from the Analytics package. |
| Agent | Discover permitted reports, explain evidence and suggest an action. | Other tools continue to work. A missing report is unavailable, never an empty result. |

**Boundary test.** A second reporting plugin must be able to compute a different comparison from the same authorized buckets. An unrelated plugin must still be able to record an event while both reporting plugins are disabled. Neither consumer can read beyond its grants.

## Platform readiness and required work

| Area | Evidence in this checkout | Design consequence |
| --- | --- | --- |
| Plugin entry points | [Agents manifest](../../plugins/agents/src/manifest.ts) declares commands, REST handlers, permissions and Studio pages. [MCP tool builder](../../services/mcp/app/src/mcp/tool-builder.ts) derives tools from permitted CLI declarations. | Use one V3 package, command schemas, explicit REST bindings and a Studio remote. Keep CLI flags representable by MCP. Verify the discovered tool name and schema in tests. No hand-maintained MCP list. |
| Agent and plugin calls | [InvokeAPI](../../core/plugin-contracts/src/api.ts) addresses commands by ID. [Agent events](../../plugins/agents/src/core/analytics/run-metrics-emitter.ts) already use tracking. | Agents can choose a discovered tool. The SDK can invoke a selected command without importing its package. Static integrations must not encode an Analytics dependency. For autonomous cross-plugin selection by capability, first verify discovery supports it or add a generic resolver. |
| Governed reads | [Permissions](../../core/plugin-contracts/src/permissions.ts) declare a boolean. [Runtime registry](../../core/plugin-runtime/src/platform/adapter-registry.ts) passes the adapter through in process and supplies a no-op over IPC. [ScopedAnalytics](../../core/platform/src/wrappers/scoped-analytics.ts) forwards event and stats reads. | **Blocker.** Separate the publisher from the reader. Route every read through the same policy in process, in the sandbox and over HTTP. Remove raw read access from the plugin-facing publisher. Source attribution alone cannot restrict reads. |
| Studio discovery | [Studio registry](../../shared/http/src/plugin-registry-routes.ts), [provider](../../studio/app/src/providers/registry-v2-provider.tsx) and [router](../../studio/app/src/router.tsx) support federated pages under `/p/*`. The current shell registers Analytics unconditionally. | Publish a built remote with manifest menus. Remove the built-in routes and icon together at cutover. Check that the remote loads with only public SDK and contract imports. |
| Other consumers | [AI insights](../../studio/app/src/modules/dashboard/components/AiInsightsWidget.tsx) references the existing usage hook. [Journey](../../e2e/journey/analytics_steps.py) and [REST scenarios](../../e2e/rest-api/scenarios/default/cases/analytics.spec.ts) exercise platform endpoints. | Check mounted consumers before deleting hooks. Preserve governed project event reads. Move product-specific usage calculations out of REST after migrating their consumers. Any optional dashboard report must use generic contributions or remain inside the plugin. |

### Two separate contracts

**Platform read contract, proposed.** A validated query selects an authorized dataset, an absolute interval, allowed measures, dimensions, optional filters, bucket size and a bounded page. The runtime binds tenant, project and principal. It validates each dimension against a catalog and applies source restrictions before aggregation. Reject arbitrary expressions, SQL, file paths and unrestricted payload selectors. Return units, buckets, completeness, visibility window, provenance and an opaque cursor where relevant. Missing capabilities produce typed diagnostics. Never export raw events to reconstruct a restricted aggregate.

**Plugin report contract, proposed.** Accept a report name, period, time zone, optional comparison, grouping, filters and a bounded result size. Resolve both windows against one clock. Request authorized primitives, calculate the report once and return the same versioned facts across transports. The plugin UI owns formatting and charts. CLI JSON and MCP retain numeric precision. A small MCP response may omit series only when requested. A tool call must never need the Studio server or its session.

**Illustrative parity fixture.** In project A, model X rises from $8 to $15 and model Y falls from $6 to $3. With full pricing coverage every client must return $18 versus $14, a $4 increase, with contributions of +$7 and −$3. A caller authorized only for X sees $15 versus $8. Neither totals nor an Other row can expose Y. Seed a third model in project B and verify it never appears. Keep project identity on the response and reject reuse of a cursor under different grants.

### Installation, navigation and removal

Two current requirements constrain the migration. [S-347](../qa/scenarios/S-347-basic-local-analytics.md) promises basic analytics on a fresh Studio install. [Navigation decisions](../product/decisions.md) put manifest pages inside Apps, while [S-362](../qa/scenarios/S-362-studio-navigation-scope.md) expects Analytics in the workspace. The following choices require updates to decisions and cases before cutover.

- **Distribution.** Recommend including the plugin by default with Studio through the normal extension store and verified release selection. Keep headless installation possible for CLI and MCP. Verify installation scope and visibility for existing and newly registered projects. Data is always project scoped. Never silently reinstall after explicit removal.
- **Placement.** Recommend Apps → Analytics using the existing multi-page menu. If a standalone rail entry is essential, add a generic, user-controlled pin for manifest sections first. Avoid a special Analytics branch in the shell.
- **URLs.** Move the four built-in pages to the plugin namespace in one cutover. Update tests, bookmarks in product docs and generated links together. Existing deep links would break. Preserving them requires a separate product decision and a generic route migration mechanism. Keep the existing paths until the switch.
- **Disable.** Hide pages, commands and tools in the affected scope. Reject stale invocations at execution time. Clear cached reports and invalidate open views on project, identity, permission or installation changes. Stop only plugin-owned scheduled evaluations. Platform publishers, retention and other authorized readers continue. Re-enable and show events captured in the gap.
- **Later automation.** A workflow can run a discovered report command as a normal step. An opt-in evaluator may publish a deduplicated Activity item with an authorized reference. Re-check permission when opening it. Keep read operations free of notification or scheduling side effects.

## Proposed reading order

Keep the selected project in view. Default to the last seven calendar days through now, with Today, Month to date and custom ranges. Display the time zone. Share the period and supported filters through the URL, including on Back. Always use project-scoped query keys and clear detail selections on project change.

| Destination | First decision | Next level | Technical detail |
| --- | --- | --- | --- |
| Overview | Did estimated spending or activity change? | Show LLM and embeddings subtotals, biggest absolute changes and newly observed event types. | Open the contributing model or filtered stream. |
| AI usage → LLM | How much did this project spend? | Estimated USD, coverage, previous period and daily cost. Rank models by cost and share of priced spend. | Expand a model for requests, input, output, cached tokens, estimated savings, failures and duration. |
| AI usage → Embeddings | How much text did we process and at what estimated cost? | Characters and requests by day, batch share, cost per 1K characters when known. | Batch size, duration and failures. Only label a job as indexing if its source says so. |
| Events → Types | Which behaviours appeared or disappeared? | Compare current and previous counts by source product and exact type. Show first and last observed dates within retained history. | Click a count to open the matching period in Stream. Include the previous period for rows with no current events. |
| Events → Stream | What just happened? | Newest first, group by day. While reading, offer “N new events” without moving existing rows. | Open exact time, actor, source version, run reference and permitted payload in a drawer. |
| Resources, when available | Is reuse improving? How much data is stored or indexed? | Cache hit ratio, scoped storage bytes, vector count for a named namespace. Show sampling time. | Link to Observability for operation volume, failures and latency in the same scope and interval. |

Keep a single lead figure and one active chart measure. Switching Cost, Requests or Tokens changes the unit and axis together. Rank rows by contribution, keep units aligned, and put diagnostics behind row expansion. On narrow screens retain name, amount and access to details. Activity remains the destination for pending work and approvals.

**Illustrative readout.** “Estimated LLM spend $12.30 · 82 of 100 successful calls priced.” Show “18 unpriced” as an actionable filter. If the previous period priced only 40%, suppress the headline growth rate and explain the coverage difference. Opening a model updates the total, coverage, chart and rows together.

## Audit of the current checkout

| Evidence | What can be reused | Limit to address |
| --- | --- | --- |
| [Analytics contract](../../core/platform/src/adapters/analytics.ts), [SQLite](../../adapters/analytics-sqlite/src/index.ts), [file](../../adapters/analytics-file/src/index.ts), [DuckDB](../../adapters/analytics-duckdb/src/index.ts) | Optional event, stats and bucket reads. SQLite supplies newest-first records and counts by type, source and actor. | getStats has no date argument. Current counts alone cannot prove first appearance. SQLite orders by timestamp alone. Add deterministic tie-breaking before incremental refresh. |
| [LLM wrapper](../../core/platform/src/wrappers/analytics-llm.ts), [usage routes](../../services/rest-api/app/src/routes/adapters.ts) | Completion and tool-call usage, model, errors, cache fields and estimated USD. | Unknown models fall back to gpt-4o-mini pricing. Stream completions carry length and chunk counts without billed tokens and are omitted from usage totals. Batched reads cap at 100,000 per success/error query and warn only in logs. |
| [LLM page](../../studio/app/src/modules/analytics/pages/analytics-llm-page.tsx), [SQLite buckets](../../adapters/analytics-sqlite/src/index.ts) | Existing date picker, per-model totals and trends. | Only the chart requests selected models. The daily route accepts rows without breakdown even when a model is selected. SQLite aggregates estimatedCost while the chart requests totalCost. Verify unit and field mapping end to end. |
| [Embeddings wrapper](../../core/platform/src/wrappers/analytics-embeddings.ts), [assembly](../../core/plugin-runtime/src/platform/adapter-registry.ts) | Text length, batch size, duration, dimensions. | The estimator defaults to OpenAI and divides by 750 and then 1,000 despite the comment equating 750 characters to 1K tokens. Check units, actual provider and model before combining costs. |
| [Platform slots](../../core/platform/src/platform-adapters.ts), [storage](../../core/platform/src/adapters/storage.ts) | FS, diskio and S3 implement storage. Metadata listing is optional. | FS is one storage implementation. Do not double count it or enumerate a bucket on every page load. Bytes written differ from bytes retained. |
| [Cache](../../core/platform/src/adapters/cache.ts), [vector store](../../core/platform/src/adapters/vector-store.ts) | Cache operations and vector count for a known namespace. | No common cache hit counters or namespace inventory. [SQLite](../../adapters/sqlite/src/vector-store.ts) counts one namespace. [Qdrant](../../adapters/qdrant/src/index.ts) calls ensureCollection during count. Require side-effect-free read capabilities before probing. |
| [Operation tracker](../../shared/http/src/operation-metrics-tracker.ts), [manifest](../../core/platform/src/adapters/adapter-manifest.ts) | Operation count, duration and error semantics, plus existing adapter discovery. | Process snapshots have no project history guarantee. Operation names key a Map. Restrict dimensions and cardinality at ingestion. There is no common adapter usage descriptor in this manifest. |

Also consider document counts for known collections and KV usage when bounded snapshots exist. Avoid scans of keys, values or customer files for dashboard rendering. Never interpret LLM prompt-cache savings as the hit ratio of the platform cache.

## Proposed data boundary

Follow [product decisions](../product/decisions.md#product-analytics-excludes-raw-adapter-operation-telemetry). Keep the retired paths in [S-121](../qa/scenarios/S-121-studio-analytics.md) absent. Preserve [project isolation](../qa/scenarios/S-201-project-analytics-and-dashboard-isolation.md) and [analytics persistence](../qa/scenarios/S-191-analytics-local-event-persistence.md).

1. Product events and model usage continue through IAnalytics. Add optional scoped period aggregates and a type summary read. Filter before aggregation. Keep compatibility with sources that only provide basic reads by reporting unavailable capabilities or bounded partial results.
2. Runtime wrappers count fixed operation names once at the provider boundary. Capture cache hits and misses separately from errors. Collect side-effect-free capacity snapshots on a bounded schedule. Keep time buckets in a metrics store with explicit retention, reset handling and a freshness timestamp. Never emit one analytics event per cache, storage or vector call.
3. Extend the existing adapter capability description with declarative measures. A measure declares a stable ID, unit, kind (counter, gauge or ratio), supported dimensions, scope, aggregation and freshness. A ratio declares numerator and denominator. Allow only known units and aggregation rules. Keep raw paths, cache keys, prompts, actor and run IDs out of metric labels.
4. A project-scoped platform reader resolves authorized sources, validates descriptors and returns measures, time buckets, coverage and permitted links. The plugin renders shared views from these measures. A new provider can supply a supported measure without a provider-specific Studio page. Shared platform totals must never appear as a project's usage.

Use half-open intervals in the selected zone, with equal calendar spans and the same elapsed portion of the final day. Price from provider-reported cost or a versioned rate at event time. Retain currency and pricing provenance. Separate legacy estimates from verified amounts. Treat unpriced, unsupported, partial, stale, failed and observed zero distinctly. Do not sum unlike currencies or duplicate retries of the same recorded event. Keep unattributed usage visible. Use explicit correlation for workflow or agent costs, never a guess from timing.

For event types, distinguish first observed in available history, returning after a gap, continuing and absent this period. A type present only in the comparison window must remain visible. Show the earliest reliable history date and gaps. After retention expiry or a process reset suppress unsupported claims about novelty. A reader's unread marker is a separate preference.

## Delivery and acceptance

Before changing behaviour, update the relevant product cases and write failing browser scenarios, then contract and adapter tests.

0. **Platform prerequisite.** Add scoped aggregates and governed sandbox reads. Ship a vertical slice of the plugin against a disposable project before switching any existing route. Verify manifest discovery, enable and disable, access revocation and report parity in local and secured modes.
1. **Spend accuracy and LLM.** Seed two priced models, one unknown model, a streamed request and an error. Verify coverage, cost units, filtering, comparison boundaries, large datasets and consistency between chart and total. Test switching projects during a pending request.
2. **Embeddings and Overview.** Verify single and batch calls, local providers, unknown prices, missing usage, zero denominators and partial totals. Confirm the overview links reproduce the same filtered numbers. Preserve the volatile-storage notice.
3. **Events.** Seed continuing, new, returning and absent types, identical timestamps and limited retention. Verify stable paging, paused refresh and drill-down into both periods.
4. **Resources pilot.** Start with cache hits divided by hits plus misses. Test mixed traffic, no reads, resets and cross-project isolation. Add storage and vector snapshots only where scope and read safety are proven. Test a second provider against the same descriptor and ensure unsupported actions stay hidden.

After slices 1–3 pass, migrate the existing screens as one release and remove duplicate navigation and calculation paths. The resource metrics store is independent of that migration. The resource pilot needs a separate architecture decision on retention, collection overhead and ownership before implementation.

## Shared reads for people and agents

The names below denote proposed plugin operations. Actual MCP names come from command discovery.

Today the [REST analytics routes](../../services/rest-api/app/src/routes/analytics.ts) and usage routes expose events and aggregates. The [command helper](../../shared/command-kit/src/helpers/use-analytics.ts) returns the adapter with optional reads. The [SDK proxy](../../sdk/platform-client/src/adapters/analytics.ts) handles telemetry, the [plugin registry](../../core/plugin-runtime/src/platform/adapter-registry.ts) uses pass-through in process and a no-op analytics implementation over IPC, and the [MCP request handler](../../services/mcp/app/src/mcp/request-handler.ts) records tool activity. None of these guarantees a shared trend result. The [manifest flag](../../core/plugin-contracts/src/permissions.ts) is a boolean.

### One plugin report implementation, several clients

Plugin handlers share report schemas and calculation code. The SDK platform reader exposes data primitives. Consumers seeking a complete trend invoke the plugin command through the standard runtime. Never fall back to direct storage on denial or unsupported capabilities.

| Proposed operation | Result |
| --- | --- |
| analytics.describe | Authorized measures, units, supported filters, dimensions, intervals, retention and available drill-downs. |
| analytics.report | Current and comparison totals, absolute and relative change, time series, ranked contributors, other and unattributed buckets, pricing coverage and warnings in one bounded response. |
| analytics.eventTypes | Counts in both windows, first and last observed, classification and evidence window. |
| analytics.events | Filtered event summaries with a stable cursor. Fetch an individual payload only through a separately authorized detail read. |

Example question — “Why did LLM spend rise this week?” Request estimated LLM cost, this week to date, previous equivalent period, daily buckets and a model breakdown ordered by absolute contribution to change. Return current and prior amounts for each model, including models that disappeared. A model falling from $8 to $3 offsets $5 of growth elsewhere. Reconcile additive contributions to the total difference. For zero baselines return an undefined percentage and the absolute change. For ratios return the numerator and denominator, with changes in percentage points. Suppress unsupported conclusions when coverage differs.

The plugin uses the authorized project and tenant and echoes effective scope, filters, time zone, exact windows, as-of time, units and completeness. Pass that same as-of time to subsequent reads. Indicate whether the source supports reproducible snapshots. A late arrival may change a historical result. Bound series length, breakdown size and detail pages. MCP defaults to compact summaries. The plugin remote owns charts, CLI owns formatting, and agents can explain measured changes or propose follow-ups. A contribution is evidence of a change, not proof of cause. No read operation can restart a service, change a binding or approve a run.

### Access and contract tests

- Separate publication, aggregate reads, event metadata and payload reads in the existing manifest and permission pipeline. Existing analytics publication must never grant new read access. Restrict sources and dimensions before aggregation, including totals, remainder buckets, actor filters and tool discovery.
- Enforce the intersection of authenticated principal, project membership, delegated token limits and applicable caller manifest. A plugin cannot impersonate an external agent. A supplied actor ID is only a filter. Personal totals require trustworthy actor attribution. Unattributed calls remain outside personal totals.
- Use the existing typed error envelope for unsupported reads, denied access and invalid filters. An unavailable source is distinguishable from measured zero. Gate links and follow-up operations independently.
- Before implementation extend S-121 and S-201 and add agent-facing cases. Seed the same two projects and fixed clock. Compare normalized Studio, CLI, MCP and sandbox SDK results for identical grants, including negative contributions, unknown pricing and retention gaps. Verify publish-only denial, restricted totals, payload denial, cross-project isolation and denied follow-up links. Ship the first report through all clients together. Preserve [volatile fallback disclosure](../qa/scenarios/S-275-studio-analytics-volatile-fallback.md).
