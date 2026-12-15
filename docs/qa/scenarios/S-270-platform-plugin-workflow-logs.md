---
id: S-270
title: Inspect platform, plugin, and workflow logs
persona: solo-developer
area: observability
priority: P1
status: planned
release: true
modes: [local]
surfaces: [cli, studio]
---

## Goal

A local user can investigate platform, plugin, and workflow failures from the always-installed CLI. If Studio is selected during installation, the same records can be inspected there. Neither surface exposes secrets.

## Steps

| # | Action | Expected |
|---|---|---|
| S-270.1 | Run `kb logs query --json` after platform and plugin activity | The command returns recent platform and plugin log entries, including each entry's level, source, message, and time. |
| S-270.2 | Run `kb logs query --plugin-id <plugin-id> --execution-id <execution-id> --level error --json`; when Workflow is selected, use a workflow run ID as the execution ID | The result contains only matching plugin, execution, and error-level entries. Workflow-specific filtering is exercised only when Workflow is installed. |
| S-270.3 | Run a failing plugin command and query logs with the correlation ID shown in its error | The query returns the log entry for that failing command with the same correlation ID. |
| S-270.4 | When Studio is selected during installation, open its Logs view after the same activity and apply the plugin, execution, and level filters; use a workflow run when Workflow is selected | Studio shows the same matching log entries as the CLI query. When Studio was not selected, the CLI log commands remain available and no Studio URL is advertised. |
| S-270.5 | Cause log output to include a secret value, then query that entry | The stored and displayed log entry contains no secrets. |

## Decision notes

This case remains planned until the installed journey proves CLI log search, correlation with a failing execution, and secret redaction. Its Studio step applies only to installs that selected Studio.
