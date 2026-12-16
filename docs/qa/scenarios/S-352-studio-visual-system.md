---
id: S-352
title: Studio — Read and operate shared controls across themes
persona: solo-developer
area: studio
priority: P1
status: active
release: true
modes: [local]
surfaces: [studio]
---

## Goal

Identify the next action, scan status and compare data across platform and plugin pages without relearning controls or losing context when the theme changes.

## Prerequisites

- [ ] A local Studio with a selected project and Marketplace available.
- [ ] For Workflows checks, select a project with run history, workflow definitions, a failed background job with a long diagnostic, and schedule display fixtures with distinct last-run outcomes.
- [ ] For plugin checks, install Commit as in S-123.

## Steps

| # | Action | Expected |
|---|---|---|
| S-352.1 | Open Marketplace in light and dark themes. Check the title and switch from Installed to Discover. Review a direct installation via `/plugins`, keyboard-focus Confirm install, then cancel. | The title is 20 px at default zoom. The primary action uses a dark surface with light text in light mode and a light surface with dark text in dark mode. The alternative stays outlined. Keyboard focus remains visible. |
| S-352.2 | Open Dashboard in each theme. Compare Gateway metrics, status tags and ordinary cards. Hover an informational card and a status tag. | Static surfaces stay flat without lift, glow or a pointer cue. Health and resource states remain readable as text with restrained theme-aware fills. Values and units remain legible. |
| S-352.3 | Open Commit at `/p/commit?source=studio`. Use the keyboard to switch from Commit Plan to the second tab, Files, then return to Commit Plan. Narrow the window and compare form controls, rows and feedback with platform pages. Check keyboard focus on clickable icons, enable reduced motion, and inspect document-style pages. | Switching to Files adds only `tab=files` and preserves `source=studio`; returning to Commit Plan removes `tab` while preserving `source=studio`. The second tab is named **Files**. Selected and focused states are distinct, including a visible focus indicator on clickable icons. Reduced motion stops decorative and continuous animation while preserving readable content. Compact controls use the shared radius and type scale. Headers and actions wrap without losing access. Technical output stays readable and dense data retains its precision. Document-style pages stay flat without elevation. |
| S-352.4 | Open `/p/workflows/runs`, select **Board**, press the left arrow to return to **Triage**, then open **Run Workflow**. Inspect the dialog without selecting or running a workflow, then narrow the viewport and scroll its content. | The view selector is a neutral segmented radio group with its selected state announced and arrow-key navigation. The dialog is one flat, unified surface with a subtle outline and 12 px corners. Its shell has no extra inset padding; the header starts 20 px from the sides, the title and close control align, and the title reserves room for the close control. The fields begin 16 px below the title. Body and footer share 20 px side insets (16 px on narrow screens); the footer stays on the same surface with its buttons aligned right. Long content scrolls without hiding the close control or footer actions. Titleless and footerless forms keep the same outer geometry. Do not start a workflow. |
| S-352.5 | Open **Add project** from Projects or first-project setup. Inspect the Create new / Connect existing choices, switch with the keyboard, then narrow the window. | The two choices are one accessible segmented control with exactly those labels. The active mode is announced and remains visibly selected; keyboard selection updates the form and keeps existing validation, errors and busy-state disabling. Both labels remain readable and reachable at narrow widths. |
| S-352.6 | In **Workflows → Runs**, filter by status and switch through **Triage**, **Board** and **Table**. Compare a short successful run with a long failed run in the unfiltered list. Narrow the window and open a run. | The project and status filter remain in effect. The user can distinguish the workflow, run identity, status and available timing in each view and reach the same run detail. Triage aligns timings in rows. Board keeps the title, compact ID, timing and error within each card at every width. The full ID and diagnostic remain accessible. A group status needs no duplicate badge or solitary progress dot. |
| S-352.7 | In **Definitions**, search by workflow name or ID, inspect the matching definition, then open its run form without submitting. Clear the search after trying a term with no matches. | The catalog distinguishes sources and keeps the workflow identity accessible. A description identical to the title appears only once. The definition and form match the selected workflow. Clearing the search restores the catalog. |
| S-352.8 | Open **Jobs**, locate the failed job by name and expand its diagnostic. Inspect its ID, timestamps, duration and attempts. | The job name and status are easy to scan. The full error and technical identity are reachable without reading a clipped table cell. A single page of results has no redundant pager. |
| S-352.9 | Inspect **Crons** with an enabled schedule whose last run failed and one with no previous run. Compare a plugin-owned entry with a user-managed entry. | Readable cadence, source expression, time zone and available next run are identifiable. Enabled state is distinct from the last execution outcome. Missing history stays explicit. Plugin entries explain their read-only state and user actions remain available where permitted. This checks presentation only and requires no scheduled execution. |

| S-352.10 | Inspect UIBox padding controls in the component catalog | Padding controls offer only the shared spacing token keys. |
