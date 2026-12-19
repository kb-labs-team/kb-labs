---
id: S-378
title: Studio — Observability metrics and correlated logs console
persona: operator
area: observability
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio]
---

## Goal

An operator inspecting KB Labs in Studio can diagnose fleet health, plugin and route performance, cache pressure, and correlated structured logs in one workflow.

## Steps

| # | Action | Expected |
|---|---|---|
| S-378.1 | Open `/observability/prometheus-metrics` with a selected project | Displays two calm `--bg-secondary` surfaces on `Overview`: (1) `Project REST` with a 4-column KPI strip (`Requests`, `Error rate`, `Latency p50`, `Uptime`), accurate histogram `min–max` bounds (never `10000ms`), and smooth non-interleaved time-series charts; (2) `Platform fleet` with green/warning/error `UIStatusMark` service rows (`Gateway`, `Project REST`), compact adapter/upstream health summary (highlighting failing items only), `Project runtimes`, and `State Broker cache` stats. |
| S-378.2 | Switch to `Plugins & Operations` on `/observability/prometheus-metrics` and click `Logs` on a plugin or operation | Displays populated `Per-Plugin Traffic` and merged `Top Operations & Routes` surfaces tagged by source (`rest` / `gateway`), hides `Per-Tenant` when at most one tenant exists, and navigates to `/observability/logs` with matching URL filter query parameters. |
| S-378.3 | Click `Endpoints` in the header on `/observability/prometheus-metrics` | Opens the `Endpoints` drawer listing copyable canonical `kb.observability/1` scrape endpoints along with contract version and advertised capabilities. |
| S-378.4 | Open `/observability/logs` without query parameters, apply severity (`All`, `Warn+`, `Errors`, or multi-level including `fatal`), service, plugin, and search filters | Opens in `History` mode by default without opening an idle Live SSE `/logs/stream` connection or a floating KPI box above the logs; shows a compact single-line status summary, a single-row filter toolbar at desktop width, URL-synced filters with dismissible chips, accurate `traceId` counting, and preserves S-270.7 keyboard expand/collapse with `aria-expanded` and matching JSON details. |
| S-378.5 | Click `Inspect` on a log row in `/observability/logs` | Opens the right-hand Log Inspector drawer showing a millisecond timestamp, structured correlation and diagnostic fields (`serviceId`, `plugin`, `operation`, `reasonCode`, `traceId`, `requestId`), stack trace when present, a `Related` logs tab, a `Raw JSON` tab, and one-click `Filter` buttons that update the Logs filters in place. |
| S-378.6 | Open `/observability/logs/:id` (via `Open full page` in the Log Inspector or directly) | Displays a compact `← Logs` back link with `Copy link` / `Copy JSON` actions, a calm `--bg-secondary` log surface (omitting `unknown` placeholders when plugin/source is absent, showing structured correlation fields with `Filter in Logs →` links and error stack trace when present), terminal-aligned `Related logs` rows without hardcoded `#fffbe6` or empty `—` columns, and a searchable `Fields` / `Raw JSON` surface. |
