---
id: S-448
title: Studio async UX, agent trigger proposals, and Marketplace 1-click TriggerTemplate sharing
persona: team-member
area: studio
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api, agent]
---

## User value

As a KB Labs user configuring automations in Studio or chat, I want all internal plumbing (`Delivery Inbox`, `ExecutionAuthority`, `AutomationGrant`, `CAS`) hidden behind three calm surfaces (`Connections`, `Triggers`, and `Activity`), 1-click auto-derived permissions, dry-run testing, agent proposals via `kb_trigger_propose`, and Marketplace workflow packages with portable `triggerTemplates` that activate safely in two clicks — usable on both desktop and mobile PWA with `0` nodes online.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Verifies Studio screens, dry-run, `kb_trigger_propose`, Marketplace `TriggerTemplate` install + Permission Diff Gate, and responsive Light/Dark EN/RU parity locally. |
| `secured` | supported | Enforces `operatorOnly` approvals for `kb_trigger_propose` and Permission Diff Gate re-authorization; blocks `kbl_pat_*` and agent self-approval (`403`). |

## Prerequisites

- **`local` & `secured`:** Studio running with EN and RU locales, Desktop (`1440×900`) and Mobile PWA (`390×844`) viewports, `0` online `kb-node` workers, and a Marketplace workflow package declaring `triggerTemplates` (plus an upgrade version adding a new permission).
- **`secured`:** Verified `browser-operator` session and a `kbl_pat_*` token.

## Steps

| # | Action | Expected |
|---|---|---|
| S-448.1 | Open `Administration → Connections`, create a GitHub connection, copy the generated Webhook URL and secret, and send a GitHub ping payload. | Screen transitions live from `Waiting for ping…` to `Connected` and automatically populates `repository.id` binding; pre-inbox rejections (`401`/`403`) appear in the Connection's `Deliveries` tab. |
| S-448.2 | Open `Workflows → Triggers` (unified `Events` + `Schedules` view with Starter Recipes empty state), create a trigger from a recipe, run `Send test event` dry-run, and click `Enable trigger`. | Provider inputs auto-map; `Permissions required` auto-derives human-readable bullets from workflow steps (plugins, shell, MCP, Vault); dry-run previews match outcome and mapped inputs with `0` runs created; 1-click `Enable trigger` atomically creates `Subscription` + `AutomationGrant`. |
| S-448.3 | In Agents chat, invoke `kb_trigger_propose` for a CI repair trigger; attempt approval as `kbl_pat_*`, click `Approve & Enable` twice as `browser-operator`, and separately attempt approving a stale proposal after target revision changed. | Proposal Card renders inline in chat and in Activity Center (`operatorOnly`) with the derived permissions summary. `kbl_pat_*` / agent self-approval fails closed with HTTP `403`. Repeat approval is idempotent (exactly 1 trigger and grant created). A stale proposal fails cleanly with HTTP `409` without silently overwriting newer settings. |
| S-448.4 | Install the Marketplace workflow package declaring `triggerTemplates`, enable its trigger bound to a project `Connection`, then upgrade the package to a version requesting a new permission (Permission Diff Gate). | On install, the trigger starts **disabled** and opens the `Bind connection & Enable` card (zero silent background execution). On upgrade with expanded permissions, the trigger pauses with status `Permissions updated` until `browser-operator` clicks `Re-authorize`. |
| S-448.5 | Inspect `Activity` (`Needs decision` Evidence Cards, `Resolved overnight`, `Campaign` rollups, `Attention`) and `Workflows → Triggers → Deliveries` (plain-language reasons + `Replay`, `Pause/Resume`) on Desktop (`1440×900`) and Mobile PWA (`390×844`) in Light/Dark and EN/RU with `0` nodes online. | `0px` horizontal overflow, `≥44px` touch targets on mobile, consistent EN/RU copy with zero mixed-language strings, no raw infra jargon (`Inbox`, `CAS`, `policyRevision`), max 1 solid inverse primary CTA per decision card, and zero node-offline errors. |
| S-448.6 | Open **`PluginSettingsPage`** for an installed plugin declaring `exports.events`, inspect its **Automations** block, click `+ Connect workflow` (navigating to `/p/workflows/triggers?source=plugin:<id>&create=1`), browse the event picker (`primary` vs `detail` grouping), review Smart Auto-Map pills, run **`Send test event`** with `sampleVariants`, and click **`Enable trigger`**. | No webhook `Connection` is required. The picker shows `granularity: "primary"` events above the `Detail events` divider. Smart Auto-Map binds matching fields as compact tokens (`3 of 3 parameters mapped automatically · Edit`, auto-expanding only for unmapped required fields). Dry-run shows the trust cue (*"Preview only — workflow will not run"*), produces `0` runs/grants, and `Enable trigger` atomically creates the `Subscription` and `AutomationGrant`. Tier 1–3 screens contain zero raw engineering jargon (codes/digests/JSON stay behind expandable `Details`). |
| S-448.7 | Open **`Deliveries`** for a plugin trigger, click **`Replay`** on a failed delivery (checking the confirmation dialog), inspect decision cards on Mobile (`390×844`), and then uninstall the producer plugin. | Replay confirmation explicitly scopes the action (*"Replay only `<name>` — sibling subscriptions will not re-run"*), executes via the real button, and never duplicates siblings. On `390×844`, every decision card (`Approval`, `Proposal`, `Needs review`) displays the **project name badge** clearly. After uninstall, the trigger displays an actionable **`Source unavailable`** state (`Reinstall` / `Delete trigger`), never HTTP `500`. |

## References

- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0057](../../adr/0057-studio-navigation-panels.md), [ADR-0064](../../adr/0064-distributed-execution-plane-and-project-nodes.md), [ADR-0068](../../adr/0068-governed-outbound-mcp-capabilities-and-proposals.md)
- [S-422](./S-422-mobile-workflow-cron-and-offline-control-plane.md), [S-429](./S-429-platform-mcp-proposals-and-activity-approval.md)
