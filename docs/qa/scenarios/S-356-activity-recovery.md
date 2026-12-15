---
id: S-356
title: Activity — Resume observation without repeating work
persona: solo-developer
area: platform-core
priority: P1
status: planned
release: true
modes: [local]
surfaces: [cli, api, agent, studio]
---

## User value

As a developer I want to catch up after losing connectivity without relaunching work.

## Prerequisites

Use a test publisher with a visible execution count, a short freshness interval and enough changes for multiple pages. Select MCP and Studio for client comparisons.

These are release acceptance criteria for [Activity v1](../../architecture/activity-protocol.md).

## Steps

| # | Action | Expected |
|---|---|---|
| S-356.1 | Read a bounded snapshot and save its change cursor. Disconnect. Publish a waiting transition, an answer, resumed progress and completion. | The publisher completes once while the observer is offline. |
| S-356.2 | Resume from the cursor through MCP with a page size of two. Follow all pages, then replay the first page. | The client can reconstruct the final state and ordered lifecycle transitions without duplicates. Re-reading changes never reissues the answer or work. |
| S-356.3 | Restart the platform and compare CLI history with Studio details. Request changes with an expired cursor. | Completed work and significant transitions survive restart. The client receives an explicit resync instruction for the expired cursor and can rebuild from a fresh snapshot. |
| S-356.4 | Stop updates from a running publisher past its freshness interval, then reconnect and report completion. | Clients show the last known state, timestamp and stale indication. Silence causes no failure or restart. The fresh authoritative update clears the warning. |
| S-356.5 | In project B submit A’s change cursor and search for A’s activity by title. | No events, titles, totals or pending requests from A are returned. The client must obtain a cursor scoped to B. |
| S-356.6 | Watch running work through a filtered cursor. Finish one matching task while paging a snapshot and then apply changes from its boundary. | The finished task leaves Live and appears once in History. No other matching task disappears at the page boundary. |
