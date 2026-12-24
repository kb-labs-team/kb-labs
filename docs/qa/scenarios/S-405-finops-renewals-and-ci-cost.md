---
id: S-405
title: Track infrastructure renewals, payment ledger, and GitHub Actions cost hotspots via @kb-labs/finops
persona: solo-developer
area: plugins
priority: P2
status: active
release: false
modes: [local]
surfaces: [cli, api, studio, agent]
---

## Goal

Track recurring infrastructure renewals, payment history, and GitHub Actions cost hotspots (billable minutes, wasted minutes on failures/cancellations, macOS 10x share, daily runner hours, Actions cache bytes, and red crons) in one zero-hardcode plugin (`@kb-labs/finops`) across CLI/MCP, REST, and Studio UI v2.

## Steps

| # | Action | Expected |
|---|---|---|
| S-405.1 | Configure recurring items in `plugins.finops.items` and run `kb finops due list --json` and `kb finops status --json` | Both commands exit 0 with monthly burn converted to `baseCurrency`, due classification (`overdue`, `due_soon`, `upcoming`) sorted by next due date, and no leaked secrets. |
| S-405.2 | Record a payment via `kb finops paid add --id <id> --json` or `POST /v1/plugins/finops/renewals/paid` | A payment record is persisted in `documentDatabase`, the item's effective `nextDueDate` advances by its billing cycle, and subsequent `kb finops due list --json` reflects the updated due date without modifying config files. |
| S-405.3 | Collect GitHub Actions telemetry via `kb finops update --json` and `kb finops ci show --json` | Reports effective billable minutes (`1x/2x/10x`), wasted wall/billable minutes and share (`failure`, `timed_out`, `cancelled`), macOS share %, daily runner hours, Actions cache bytes, and ranked workflows/jobs; missing tokens report `sourceStatus.status = "missing_token"` rather than synthetic zeros. |
| S-405.4 | Trigger renewal/budget/CI threshold breaches and inspect `kb finops anomalies list --json` and `GET /v1/plugins/finops/attention` | Returns structured anomalies with `entityId`, `evidence`, and `nextTools`, plus a non-null Studio attention label summarizing active issues. |
| S-405.5 | Install `@kb-labs/finops` into an isolated project, run `kb finops --help`, `kb finops status --json`, `kb finops due list --json`, and `kb finops anomalies list --json`, then run `kb marketplace uninstall @kb-labs/finops --json` | CLI discovers all FinOps commands, returns structured JSON without leaking secrets, and uninstalls cleanly with exit code 0. |
