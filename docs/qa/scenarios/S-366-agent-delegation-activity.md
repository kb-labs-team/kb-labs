---
id: S-366
title: Agents — Follow delegated work and limits
persona: solo-developer
area: agents
priority: P1
status: planned
release: false
modes: [local]
surfaces: [studio, api]
---

## User value

As a developer I can understand child failures and resource limits while
following a delegated task in Activity.

## Prerequisites

Select Agents and Studio with a deterministic provider. Configure a parent
that submits two children, one failing, and a fixture with bounded concurrency.

## Steps

| # | Action | Expected |
|---|---|---|
| S-366.1 | Run the parent and open Activity while both children run. | Each child has its own record linked to the parent in the owning project. Summaries omit prompts and replies. |
| S-366.2 | Let one child fail and the other finish. Inspect the parent and child outcomes. | The failure is visible on the child and available to the parent. The successful sibling retains its result. |
| S-366.3 | Submit beyond the configured concurrency and queue limits, then exceed the nesting limit. | Work within the limits proceeds. Rejected work has an explicit reason and is not reported as running. |
| S-366.4 | Stop the parent with a child running and another queued. | Child work receives cancellation, queued work does not start, and Activity reflects the settled outcomes. |
| S-366.5 | Make Activity publication unavailable during a run. | The caller receives the original execution outcome. Publication failure never causes a second execution. |
