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
| S-270.2 | Run `kb logs query --plugin-id <plugin-id> --execution-id <execution-id> --level error --json` for a failing plugin execution | The result contains only entries matching the selected plugin, execution ID, and error level. |
| S-270.3 | Run a failing plugin command and query logs with the correlation ID shown in its error | The query returns the log entry for that failing command with the same correlation ID. |
| S-270.4 | On a local install with Studio selected, open its Logs view after the same failing plugin activity and apply the plugin, execution, and level filters; use a workflow run when Workflow is selected | Studio shows the same matching log entry as the CLI query, including the selected plugin, execution ID, error level, and correlation ID. When Workflow is selected, the query is scoped to the same workflow run. CLI availability and the absence of an unselected Studio endpoint are verified by S-348. |
| S-270.5 | Cause log output to include a secret value, then query that entry | The stored and displayed log entry contains no secrets. |
| S-270.6 | When Workflow is selected, run a failing plugin command as a workflow step and query `kb logs query --plugin-id <plugin-id> --run-id <workflow-run-id> --level error --json` | The result contains only matching error entries for that plugin and workflow run. The run ID remains distinct from each step execution ID. This step is exercised only when Workflow is installed. |
| S-270.7 | Focus a log row in Studio and activate it with the keyboard, then activate it again | The row announces its expanded state and displays the matching JSON details; the second activation collapses them. |

## Decision notes

This case remains planned until the installed journey proves unfiltered and filtered CLI queries, failure correlation, redaction in stored and human-readable output, and Studio filtering on the same installed records. The Studio step applies only to installs that selected Studio; the Workflow run filter applies only when Workflow is selected.
