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
doc_targets: [use/settings-and-diagnostics, plugins/analytics/README.md]
---

## Goal

A local user can see a small summary of recorded product activity and model usage when Studio is part of the selected installation, without requiring analytics as a prerequisite for CLI use.

## Prerequisites

- [ ] A local installation with Studio selected and the default analytics adapter available.
- [ ] The fixture has recorded at least one product event; include model usage when an LLM-backed operation is available.

## Steps

| # | Action | Expected |
|---|---|---|
| S-347.1 | Open `/p/analytics/overview` in the selected project's Studio and inspect its totals | The overview shows the recorded event total and model usage totals when present. It does not show adapter cache, storage, or vector-store telemetry as product analytics. If no model usage was recorded, the view identifies the absence of usage rather than presenting it as measured zero. |
| S-347.2 | Restart the platform, then reload `/p/analytics/overview` for the same selected project | The same previously recorded local event remains present, and the total event count does not decrease across the restart. New events recorded during the restart window may increase the total. |

## Scope

Detailed event browsing, date and model filters, and adapter-specific analytics errors remain covered by [S-121](S-121-studio-analytics.md) outside the Release 1 gate.
