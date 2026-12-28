---
id: S-459
title: Marketplace workflow & TriggerTemplate publication, allow-listed scanning, immutable promotion, and upgrade reauthorization
persona: solo-developer
area: studio
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a workflow author sharing reusable automations in the Marketplace, I want one click to open a publication review that assembles a clean allow-listed package (stripping nested secrets, local paths, and hidden bindings), scans the entire output artifact, compares declared vs derived effective permissions, publishes an immutable candidate with CAS channel promotion, installs disabled, and pauses consumer triggers whenever an upgrade expands capabilities.

## P0 Security Acceptance Gate

> **Feature delivery priority: P1 · Security assertions below: P0 mandatory acceptance gate.** Secret/binding sanitization, full artifact scanning, fail-closed blocking, declared-vs-derived capability comparison, immutable candidate integrity, CAS promotion, disabled install, and reauthorization on upgrade must all pass before publication features ship.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Exercises allow-listed package assembly, full artifact secret/path scan, `TriggerTemplate` export preview, and `PermissionDiff` comparison locally. |
| `secured` | supported | Enforces immutable candidate publishing, channel-revision CAS promotion (`409` on stale promotion), disabled installation, and `browser-operator` reauthorization on capability expansion (`403` for `kbl_pat_*`). |

## Prerequisites

- **`local` & `secured`:** Workflow referencing a nested workflow, job hook, shell allow-list, MCP tool binding, required secret name, linked `Connection` binding, `Pin Data`, and an intentional test artifact containing **nested secrets, local absolute paths, and hidden bindings** in YAML, scripts, comments, README, and embedded files.
- **`secured`:** Marketplace registry with an already-published `v1.0.0` package (installed in a consumer project with an active trigger), a `v1.1.0` upgrade expanding derived capabilities while under-declaring `requiredPermissions`, and a competing channel revision for stale promotion testing.

## Steps

| # | Action | Expected |
|---|---|---|
| S-459.1 | **[P0 Security]** Click **`Publish to Marketplace`** on a workflow containing **nested secrets, `connectionId`, `grantId`, webhook URLs, `Pin Data`, local absolute paths, and hidden bindings** inside YAML, scripts, comments, README, metadata, and embedded files. | One click opens the **publication review** (does not publish silently). Publisher assembles a **fresh, allow-listed distributable package** separate from the editable source document, forcing `enabled: false` on all triggers and stripping `Pin Data`, `connectionId`, `grantId`, webhook URLs, and secrets. Full-artifact scan checks **YAML, scripts, comments, README, metadata, and embedded files**: any residual secret pattern, local path, or unsanitized hidden binding **blocks publication fail-closed** with exact file/line findings. |
| S-459.2 | **[P0 Security]** Inspect the **`PermissionDiff`** review when the package's **declared `requiredPermissions`** omit a capability actually used by a nested workflow, job hook, shell allow-list, MCP tool, or secret requirement. | Publisher derives **effective capabilities** across the workflow, nested calls, hooks, shell allow-lists, MCP tools, and secret requirements — reusing and extending `TriggerTemplate` and `TriggerTemplatePermissionDiff`. **Declared-vs-derived permission mismatch is flagged prominently** and blocks misleading publication until reconciled. |
| S-459.3 | **[P0 Security]** Confirm publication of the reviewed artifact digest, inspect the published record, and attempt a **`stable` channel promotion** using a **stale channel revision**. | Explicit final action publishes **exact reviewed artifact digest** as an **immutable candidate** (zero `(x, y)` coordinates, portable `TriggerTemplate` + generated README preview). `stable` promotion enforces ADR-0069 integrity and channel-revision CAS: **stale promotion is rejected (`409`)** without overwriting the newer channel pointer. |
| S-459.4 | **[P0 Security]** Install the published package into a consumer project (`S-439.4`) and inspect initial trigger state. | Installed workflow and `TriggerTemplate` start strictly **disabled** (`Bind connection & Enable` card, zero silent background execution). Required secret slots appear empty and unbound. |
| S-459.5 | **[P0 Security]** Upgrade the consumer project from `v1.0.0` to **`v1.1.0`** where effective capabilities expanded; test attempted execution before and after `browser-operator` reauthorization. | Existing trigger automatically **pauses** with status **`Permissions updated`**, displaying the exact derived `PermissionDiff`. Autonomous execution stays blocked until a verified `browser-operator` clicks **`Re-authorize`** (`403` for `kbl_pat_*` / `kbl_app_*` in `secured` mode). |
| S-459.6 | Publish and install a `TriggerTemplate` referencing a plugin domain event into a project where that producer plugin is **not** installed. | The template installs disabled and portable, clearly listing the required producer identity and event contract, with zero auto-created `AutomationGrant`s and zero leaked source `projectId` values. |
| S-459.7 | Install the producer plugin and bind the template; then apply both a breaking producer schema upgrade and a workflow package permission expansion. | **Schema Diff Gate** and **Permission Diff Gate** surface as **two independent confirmations** inside the review drawer. Confirming one never silently confirms or clears the other. |

## References

- [ADR-0072](../../adr/0072-visual-workflow-studio.md) (`§3.4`), Async Automation ADR (`ADR-0071` post-rebase; currently [ADR-0069](../../adr/0069-asynchronous-event-triggers-and-durable-workflow-delivery.md))
- [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md), [ADR-0064](../../adr/0064-distributed-execution-plane-and-project-nodes.md)
- [S-437](./S-437-trigger-and-connection-lifecycle-and-yaml-import.md), [S-439](./S-439-studio-async-ux-trigger-proposals-and-marketplace-templates.md)
