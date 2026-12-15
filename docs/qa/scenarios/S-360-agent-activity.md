---
id: S-360
title: Agents — Observe work through project Activity
persona: solo-developer
area: agents
priority: P1
status: planned
release: false
modes: [local]
surfaces: [cli, studio, api]
---

## User value

As a developer I can follow an agent run in Activity without exposing the conversation.

## Prerequisites

Select the optional Agents plugin and a deterministic test provider. Use a
task containing a unique private phrase and two overlapping child tasks.

## Steps

| # | Action | Expected |
|---|---|---|
| S-360.1 | Start a task from CLI and then from Studio. Inspect each in Activity while it runs and after completion. | Each invocation publishes a separate activity with actual progress and a terminal outcome. Prompts, tool inputs and reply bodies stay out of public summaries. |
| S-360.2 | Follow two child tasks under one run. Let one succeed and one fail. | Distinct child records stay attached to the correct parent and display their individual outcomes. |
| S-360.3 | Repeat with publication unavailable. | The original command and session still report the execution outcome. The publisher never repeats an agent call to recover telemetry. |
