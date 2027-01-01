---
id: S-472
title: Native agent uses evidence efficiently
persona: solo-developer
area: agents
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [agent, cli, studio]
---

## Goal

A developer gets a verified result from Native without unnecessary delegation or repeated inspection.

## Steps

| # | Action | Expected |
|---|---|---|
| S-472.1 | Start Native on a bounded task and inspect its generated instructions. | Instructions favor direct work and delegation only for independent work that benefits from the overhead. |
| S-472.2 | Inspect the generated instructions for independent reads and completed checks. | Instructions favor batching independent calls and reusing current evidence while requiring relevant verification and rechecking after changes. |
| S-472.3 | Read a short source file with many short lines, then request just two lines at an explicit offset. | Native returns the complete small file in one default read within the tool limits. It respects the requested window on the second read. |
| S-472.4 | Run a context filter and then append memory and an execution reminder. | Each stage receives the previous stage’s messages and tools. Later reminders cannot restore discarded content or removed tools. The saved history stays intact. |
| S-472.5 | Advance a ten-round conversation through rounds 11–16. Change an earlier message and repeat. | Summarization groups old rounds, reuses the summary while the boundary remains stable, preserves the task and recent tool results, and invalidates a changed prefix. A new batch carries the previous summary forward. |
| S-472.6 | Run a short conversation past ten rounds below the request budget, then exceed it with larger content. | The smaller request keeps evidence and makes no compaction call. Large requests compact old rounds while preserving the original task and the latest tool outputs. |
| S-472.7 | Trace a filtered request with default settings and with debug explicitly enabled. Finish a fast hook before its deadline. | Normal sessions retain timings and reported usage without copying the provider request into debug events. Missing counters remain unknown. Only explicit debug records the filtered messages actually sent, without discarded content. A finished hook releases its deadline timer. |
| S-472.8 | Start a Dev execution and inspect the first tool request. Repeat with a read-only profile. | The development agent can select a file write, patch or replacement immediately. Ask still gates execution. The read-only profile receives no additional edit tools. |
| S-472.9 | Start Dev in an installed project with another installation first on PATH. Inspect Native and Codex tools, then request a new Studio plugin. Repeat without a managed CLI. | The platform skill describes the standalone workflow, package installation, UI tests, grouping edits, verification and user consent. The shell reports available executables without including task instructions. The current platform's managed CLI wins over the other installation. Without a managed CLI the shell makes no claim that scaffolding is available. The tool still requires the ordinary Ask decision. |
| S-472.10 | Ask for a procedure that mentions future file paths without executing it. Repeat with a required inspection of a project file and a claim of completed work. | Guidance can describe proposed paths without reading nonexistent files. An applicable guide can establish defaults. Claims about the current project still require inspection. It cannot certify completion, satisfy a required inspection, bypass a pending correction or approve a plan. The trace distinguishes guidance from observed results. |
| S-472.11 | List an empty directory, then add a hidden configuration directory and repeat with and without ignored builds. | Only a truly empty directory is called empty. Filtered entries are counted without disclosing their names. The response distinguishes unlisted entries from visible pages and explains the limits of include_ignored. |
