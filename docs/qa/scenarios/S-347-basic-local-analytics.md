---
id: S-347
title: Local — inspect basic usage analytics when Studio is installed
persona: solo-developer
area: analytics
priority: P1
status: planned
release: true
modes: [local]
surfaces: [studio]
---

## Goal

A local user can see a small summary of recorded product activity and model usage when Studio is part of the selected installation, without requiring analytics as a prerequisite for CLI use.

## Prerequisites

- [ ] A local installation with Studio selected and the default analytics adapter available.
- [ ] The fixture has recorded at least one product event; include model usage when an LLM-backed operation is available.

## Steps

| # | Action | Expected |
|---|---|---|
| S-347.1 | Open `/analytics/overview` in the selected project's Studio | The overview shows the recorded event total and model usage totals when present. It does not show adapter cache, storage, or vector-store telemetry as product analytics. If no model usage was recorded, the view identifies the absence of usage rather than presenting it as measured zero. |
| S-347.2 | Repeat the overview request after a platform restart | Previously recorded local analytics remain available after restart. |

## Scope

Detailed event browsing, date and model filters, and adapter-specific analytics errors remain covered by [S-121](S-121-studio-analytics.md) outside the Release 1 gate.
