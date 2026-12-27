---
id: S-456
title: Responsive Desktop, Tablet, and Mobile PWA boundaries, EN/RU themes, and 0-workers vs browser-offline separation
persona: solo-developer
area: studio
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a developer working across Desktop, Tablet, Mobile PWA, and cloud projects with no online workers or flaky connectivity, I want each viewport and network state to behave honestly — full studio on Desktop, drawer editing on Tablet, safe read/approve/pause/replay operations on Mobile PWA, EN/RU parity in both themes, and a clear distinction between `0` available workers (Control Plane still works, repo runs queue) and a fully offline browser (mutations blocked).

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Verifies Desktop (`1440×900`), Tablet (`768×1024`), and Mobile PWA (`390×844`) across Light/Dark themes and EN/RU locales. |
| `secured` | supported | Distinguishes `0` online `kb-node` workers (Control-Plane authoring, permissions, PR export, and queued runs stay available) from full browser offline (all mutations fail closed). |

## Prerequisites

- **`local` & `secured`:** Studio PWA built with EN and RU locales and Light/Dark themes; viewports `1440×900`, `768×1024`, and `390×844`.
- **`secured`:** Cloud project with `0` online `kb-node` workers, cached plugin manifest snapshot in Control Plane, one run in `waiting_approval`, and browser offline toggle available.

## Steps

| # | Action | Expected |
|---|---|---|
| S-456.1 | Open the builder on **Desktop (`1440×900`)** in **EN and RU**, both **Light and Dark** themes; toggle `Split YAML` and open the right inspector. | All three zones fit comfortably with `0px` horizontal page overflow, zero clipped labels, zero mixed-language chrome (technical IDs/cron/`uses`/`${{ ... }}` stay monospace English per `ADR-0062`), and verified contrast in both themes. All plain-language labels match ADR-0072 §4.6 (`Permissions required`, `Review changes`, `Waiting for approval`, `Changes pending`, `Retry failed changes`). |
| S-456.2 | Open the builder on **Tablet (`768×1024`)** in EN/RU and Light/Dark; tap a step node and trigger card. | Graph stays full-width; tapping a node/trigger opens a **drawer inspector** (dismissible via tap-outside/`Esc`). `Split YAML` opens as a full-view tab rather than a cramped 3-column split. Interactive hit targets are touch-friendly (exceeding `20×20px` on handles). |
| S-456.3 | Open the workflow on **Mobile PWA (`390×844`)** in EN/RU and Light/Dark on both run-detail and definition routes. | Renders **`Live Graph` + `Approval` / `Pause` / `Replay` only** with `≥ 44px` touch targets and `0px` horizontal overflow. Zero `+` editing handles, palette insertion, or touch drag-and-drop node editing; navigating to `/edit` shows a calm message (`Open on desktop or tablet to edit workflow structure`). |
| S-456.4 | In **`secured` mode with `0` available `kb-node` workers** (browser online), author a workflow using the manifest snapshot autocomplete, inspect `Permissions required`, click **`Export to PR`** / **`Download YAML`**, and trigger a repo-bound **`Run`** vs repo-bound **`Test this step`**. | **Authorized Control-Plane operations remain available** with zero node-offline errors (`S-422`): static authoring, schema validation, permission calculation, `Export to PR`, and `Download YAML` succeed cleanly (snapshot timestamp shown). Repo-bound `Run` queues honestly as `queued` (`Waiting for project node to come online`); repo-bound `Test this step` is disabled with plain-language reason. Static `Dry-run` against fixtures remains usable. |
| S-456.5 | Drop browser connectivity (**fully offline**) while viewing a workflow draft or `waiting_approval` run on Desktop or Mobile PWA. | Displays distinct offline state (`Offline — showing cached state`, clearly separated from `0 workers online`). **All mutations are blocked / disabled fail-closed** (`Save`, `Approve`, `Pause`, `Replay`, `Export to PR` never queue unsafe security mutations blindly). Reconnecting restores normal state cleanly. |

## References

- [ADR-0072](../../adr/0072-visual-workflow-studio.md) (`§4.6`), [ADR-0062](../../adr/0062-studio-and-plugin-internationalization.md), [ADR-0064](../../adr/0064-distributed-execution-plane-and-project-nodes.md)
- [S-422](./S-422-mobile-workflow-cron-and-offline-control-plane.md), [S-439](./S-439-studio-async-ux-trigger-proposals-and-marketplace-templates.md)
