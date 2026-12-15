---
id: S-357
title: Activity — Choose what appears and how long it remains visible
persona: solo-developer
area: platform-core
priority: P1
status: planned
release: true
modes: [local]
surfaces: [cli, studio]
---

## User value

As a developer I want useful history without a row for every query.

## Prerequisites

Use a controllable clock, Studio, Workflow and a test publisher that can run the same job with or without publishing. Give both publishers equivalent project permissions.

## Steps

| # | Action | Expected |
|---|---|---|
| S-357.1 | Open Activity from Studio. Run a job without publishing, then repeat with explicit publication. Run a fast workflow whose owner publishes one root. Refresh the list. | Only the published job and workflow appear as roots, once each. Neither dispatch, duration, propagation of context nor refreshing the list creates additional records. |
| S-357.2 | Publish a standalone event and a completed activity. Keep a second activity waiting for input. Run cleanup just before and just after 14 days. | With the proposed default, the completed record ages from completion and the event from publication. Only those two expire. The waiting record and request remain usable. |
| S-357.3 | Set retention to seven days, then repeat with thirty days. Inspect eight-day-old completed work in separate fresh fixtures. | The seven-day profile removes it and the thirty-day profile retains it. Linked work never crosses project boundaries. |
| S-357.4 | As a publisher without access to update another owner's activity, submit the same update with source labels Workflow, Marketplace and a custom label. Then update the publisher's own activity. | Each unauthorized update fails and leaves the target unchanged. The authorized update succeeds without registering a special source or installing a Studio extension. |
