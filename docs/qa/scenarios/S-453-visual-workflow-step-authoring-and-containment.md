---
id: S-453
title: Step authoring palette, declarative Gate/Approval/Wait-Event editors, and strictly contained Test this step
persona: solo-developer
area: studio
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a workflow author assembling and debugging pipelines, I want fast edge `+` / `⌘K` step insertion from Builtins, installed Plugins, Agents, Sub-Workflows, and Templates; declarative editors for `Gate`, `Approval`, and `Wait Event` with zero spaghetti arrows; and isolated single-step testing (`Test this step`) that enforces strict execution containment so external writes and unisolated commands can never cause accidental side effects.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | External writes remain **strictly `SIMULATED`** even in `local` mode (`ADR-0072` §2 #5). Real `builtin:shell` / `workspace-patch` test execution requires verified disposable isolation and explicit confirmation. |
| `secured` | supported | Enforces RBAC, `AutomationGrant`, recursive nested/agent containment, and runner isolation attestation; disables execution when `0` project nodes are online or containment cannot be attested. |

## Prerequisites

- **`local` & `secured`:** Open workflow with ≥ 4 steps including a plugin with `inputSchema`, a `builtin:gate`, a `builtin:approval` with upstream artifacts, a `builtin:wait-event`, a `builtin:shell`, an external write plugin (e.g., `github.comment`), an unknown/uninstalled capability step, and a nested workflow/agent step.

## Steps

| # | Action | Expected |
|---|---|---|
| S-453.1 | Hover/focus an edge (touch target exceeds `20×20px` on touch devices) and click **`+`** (or press `⌘K`), search and insert steps across groups (`Builtins`, `Plugins & Commands`, `Agents`, `Sub-Workflows`, `Templates`), and inspect the generated `inputSchema` form. | Palette navigates by keyboard (`↑`/`↓`/`Enter`/`Esc`), marks typed plugins with `schema`, renders `Agents` with model/permission preview, checks sub-workflows for indirect cycles (`A → B → A`), and flags uninstalled templates honestly (`Requires install`, no secrets carried over). Plugins lacking `inputSchema` show a clean key-value/JSON fallback; uninstalled referenced plugins remain visible as `invalid` with preserved `with:` data. |
| S-453.2 | Select `builtin:gate`, add routes (`continue`, `fail`, `restartFrom`, `skipTo`) via **`+ Branch`**, attempt an invalid route (target reordered past the gate or deleted) and an unbounded loop (`maxIterations: 0` or omitted). | Freehand arrow drawing is disabled. `restartFrom` lists **strictly earlier steps** in the same job; `skipTo` lists **strictly later steps**. Invalid targets and unbounded loops (`maxIterations` missing/zero) produce **blocking red validation errors**. Valid routes draw right-side gutter arcs using authoritative `GateOutput` fields (`decisionValue`, `action`, iteration details). |
| S-453.3 | Configure `builtin:approval` via the Evidence/Artifact selector (`ApprovalReviewItemSchema`) and configure `builtin:wait-event` with an **empty `correlationKey`**, then fill a valid `correlationKey` expression. | `Approval` offers upstream artifacts with `showInSummary`, `editable`, and `decisions` checkboxes (flagging undeclared artifacts). **`Wait Event` treats an empty `correlationKey` as a blocking validation error** (`ADR-0072` §4.5). Valid config exposes authoritative `WaitEventOutput` fields (`matched`, `timedOut`, `payload`), `lookbackMs`, `timeoutMs`, and `onTimeout`, warning when `lookbackMs > timeoutMs`. |
| S-453.4 | Pin step #3's output (`S-452`), select downstream step #4 (pure transform / read-only step), and run **`Test this step`**; verify upstream execution counters. | **Steps #1–#3 do not execute (`0` upstream execution counters; marked `Skipped · pinned upstream`).** Step #4 runs with bounded resources, displays `BorderBeam` (`--link`, `4s`), and returns status, `tabular-nums` duration, logs, and output with `Pin this output` / `Copy as chip`. Missing upstream pin prompts to pin a sample rather than failing silently. |
| S-453.5 | Run **`Test this step`** against: (a) an **external write plugin**, (b) an **unknown capability**, (c) a **nested workflow / agent** containing a write step, (d) **`approval` / `wait-event`**, and (e) **`builtin:shell` / `workspace-patch`** with and without verified disposable sandbox attestation. | (a) External writes are **strictly `SIMULATED` in both `local` and `secured` modes** (zero real dispatch). (b) Unknown capabilities are blocked or `SIMULATED`. (c) Nested workflows and agents **recursively enforce identical restrictions**. (d) `approval` / `wait-event` use synthetic decisions/events without creating real approval records or durable waits. (e) `builtin:shell` / `workspace-patch` default to `SIMULATED`; real execution requires **verified disposable isolation** (no host mounts, inherited secrets, unrestricted network, Control-Plane creds, container sockets, or persistent workspace edits) + explicit authorization. A `runsOn: sandbox` label alone without runner attestation **disables** real execution. |
| S-453.6 | Test clipboard/selection ergonomics: `⌘C` / `⌘V` / `⌘D`, `Shift+Click` multi-select, group reorder, and structured keyboard outline. | Duplicate/paste generates unique semantic IDs, rewrites internal references within the selection, and strips pinned/secret values. Keyboard-only users can perform equivalent navigation and insertion via the accessible structured outline. |

## References

- [ADR-0072](../../adr/0072-visual-workflow-studio.md) (`§2 #5`, `§3.2`, `§4.5–§4.6`), [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0064](../../adr/0064-distributed-execution-plane-and-project-nodes.md)
- [S-433](./S-433-platform-app-events-and-gitops-incident-remediation.md), [S-439](./S-439-studio-async-ux-trigger-proposals-and-marketplace-templates.md)
