---
id: S-450
title: Visual Workflow Studio entry points, Starter Recipes, historical run provenance, and Marketplace fork
persona: team-member
area: studio
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api, agent]
---

## User value

As a developer or team member opening Visual Workflow Studio, I want five frictionless entry points — empty canvas, curated Starter Recipes, AI-to-draft generation, jumping directly from a failed historical run to its broken step, and forking a Marketplace workflow cleanly with bindings and secrets stripped — with unambiguous revision provenance so I never mistake a drifted draft for the code that actually ran.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | All entry points operate locally; AI-to-draft writes only to an unsaved draft; fork writes into local `.kb/workflows/` after confirmation. |
| `secured` | supported | Enforces project RBAC (`workflows:write` to save/fork); read-only `viewer` can preview only; AI-to-draft never auto-activates triggers or widens `AutomationGrant`; Marketplace fork strips bindings/secrets and keeps triggers disabled until `browser-operator` binds and enables. |

## Prerequisites

- **`local` & `secured`:** Studio running in EN and RU with Light and Dark themes; at least one failed historical workflow run whose Git workflow definition has since changed on `master`; one Marketplace workflow package declaring `inputs`, `secrets: [GITHUB_TOKEN]`, connection bindings, and `triggerTemplates`.
- **`secured`:** Verified `browser-operator` session and a read-only `viewer` account.

## Steps

| # | Action | Expected |
|---|---|---|
| S-450.1 | Open `/p/workflows/new` and select **Empty canvas**; inspect the canvas header, grid, and right inspector. | Canvas renders the calm graphite dot grid with a `Manual` trigger pill, edge `+` handle, and header answering all four provenance questions (`Project / Workflows / <name>`, draft state, `[Edit | Dry-run | Live Run]`, source revision). Right inspector shows Workflow Summary (`name`, `version`, `description`, `inputs`), not an empty placeholder. Zero `(x, y)` coordinates appear in YAML. |
| S-450.2 | Open `/p/workflows/new` → **Starter Recipes**, preview available recipes (`Recover failing CI`, `PR AI Review`, `Review Marketplace plugins`, `Diagnose ArgoCD incidents`, `Morning digest`), and select `Recover failing CI`. | Gallery renders calm monochrome previews with step counts and required plugins. Selection populates an unsaved editable draft with trigger row, typed `steps[]`, `phases`, and auto-derived `Permissions required` summary without committing to Git. |
| S-450.3 | Invoke **Describe to Agent** with a natural-language CI-repair prompt, inspect the streamed proposal, and tweak one parameter before accepting. | Agent produces a proposal-only visual draft bound to the base document hash (`S-458` governs full visual diff review and approval). Unrecognized `uses:` nodes show `invalid` status with 1-line reason without crashing the canvas. No file is committed and no trigger is enabled until explicit save and authorization. |
| S-450.4 | Open the **failed historical run** created before subsequent Git edits on `master`, inspect its provenance header, click **`Edit this step`** on the failed step, and inspect restart options. | Run header explicitly displays the **original immutable execution revision** alongside the current branch revision and exposes **`Compare with run`** (never overlaying old success states onto changed steps unlabelled). Clicking **`Edit this step`** opens the current draft in `Edit` mode, reveals/expands the owning job, focuses the target logical step ID, and pins `StepRunError` (`message`, `code`, `hint`) inside the inspector. When the source file was deleted/renamed, offers `Inspect snapshot (read-only)` and `Recreate as new workflow draft`. |
| S-450.5 | Fork the Marketplace workflow package containing connection bindings, secret values, webhook URLs, and active `triggerTemplates` into the project. | Before fork, preview is strictly read-only (`Read-only · Marketplace`, no `+` handles). Forking creates a **sanitized disabled draft**: all `connectionId`, webhook URLs, secret values, `Pin Data`, and active `AutomationGrant` bindings are stripped; required secret names render as unbound slots (`GITHUB_TOKEN · Not bound`); all `triggerTemplates` load as **disabled** placeholders requiring `Bind connection & Enable`. Unverified/third-party plugins display ADR-0064 trust badges before fork. |
| S-450.6 | After editing a step incompatibly (changed inputs/step ID) or viewing a run with an expired checkpoint, inspect **`Rerun from here`** vs **`Replay original`** vs **`Run again`**. | Three distinct commands are clearly presented (`ADR-0072` P0.5). Incompatible **`Rerun from here`** is blocked/disabled with a plain-language explanation (e.g., `Upstream inputs changed — checkpoint incompatible`), while **`Run again`** (current approved definition from start) and **`Replay original`** (immutable original snapshot) remain explicitly labeled. |
| S-450.7 | Open a recipe, AI draft, or Marketplace fork as a read-only `viewer` account (`secured` mode). | Preview remains accessible, while `Save` and `Fork into project` are disabled with an explicit RBAC reason (`Requires workflows:write`). |

## References

- [ADR-0072](../../adr/0072-visual-workflow-studio.md) (`P0.5`, `§2`, `§4.1`), Async Automation ADR (`ADR-0071` post-rebase; currently [ADR-0069](../../adr/0069-asynchronous-event-triggers-and-durable-workflow-delivery.md))
- [ADR-0057](../../adr/0057-studio-navigation-panels.md), [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md), [ADR-0064](../../adr/0064-distributed-execution-plane-and-project-nodes.md)
- [S-439](./S-439-studio-async-ux-trigger-proposals-and-marketplace-templates.md)
