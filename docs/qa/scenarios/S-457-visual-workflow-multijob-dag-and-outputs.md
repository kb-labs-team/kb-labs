---
id: S-457
title: Multi-job parallel DAGs, job-scoped outputs, artifact handoffs, hooks, and deterministic layout stability
persona: project-admin
area: workflow
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a workflow author building multi-job pipelines, I want deterministic two-level DAG editing (`job:<id>` + `step:<jobId>:<stepId>`) with zero coordinates in YAML, strict job-scoped step outputs (`steps.<id>.outputs.*`) and explicit job exports (`jobs.<id>.outputs.*`), separate artifact handoff overlays, job hooks anchors, and honest concurrency indicators so parallel jobs execute accurately and render identically across reloads, locales, and single-to-multi-job transitions.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Validates and executes multi-job diamond DAGs locally with job-scoped output maps and explicit `jobs.<id>.outputs`. |
| `secured` | supported | Preserves per-job `runsOn`, `isolation`, and `kb-node` trust boundary frames alongside scheduler/concurrency group limits. |

## Prerequisites

- **`local` & `secured`:** Multi-job diamond DAG workflow (`plan` → parallel `lint` + `build` → `deploy`) where both `lint` and `build` contain a step with the **same ID (`run`)**, plus `jobs.build.outputs.version`, `artifacts.produce`/`consume`/`merge`, job hooks (`pre`, `post`, `onSuccess`, `onFailure`), and an initial single-job workflow to test the single-to-multi-job transition.

## Steps

| # | Action | Expected |
|---|---|---|
| S-457.1 | Open and run the **diamond DAG** where parallel jobs `lint` and `build` both define a step named **`run`**, and `deploy` consumes `${{ jobs.build.outputs.version }}` (`needs: [lint, build]`). | Macro `TB` DAG arranges `plan` → parallel lane (`lint`, `build`) → `deploy` with zero `(x, y)` keys in YAML. **No output collision occurs:** `steps.run.outputs.*` resolves strictly within its own job (`ADR-0072` P0.2), and `jobs.build.outputs.version` exports explicitly using `{ source: ${{ ... }} }`. Panel distinguishes jobs **eligible to run concurrently** from jobs **actually running concurrently** (reflecting scheduler limits, concurrency groups, and available workers). |
| S-457.2 | Introduce each structural error one at a time: (a) **missing dependency** (`needs: [ghost]`), (b) **dependency cycle** (`a → b → a`), (c) **duplicate step ID inside one job**, (d) **undeclared cross-job reference** (`jobs.build.outputs.undeclared` or `steps.other_job_step.outputs.x`), and (e) **unresolved required job output**. | Every case is **rejected with explicit blocking validation errors** targeting the offending job/step/edge. None silently evaluates to empty string or breaks graph rendering. |
| S-457.3 | Simulate and execute a **skipped producer job** and a **failed dependency job** feeding downstream `deploy`. | Downstream `deploy` clearly shows `pendingDependencies` / blocked status. Unavailable outputs from skipped or failed producers follow explicit unavailable semantics — **never silently coerced into an empty string**. |
| S-457.4 | Toggle the **`Artifacts`** overlay on the canvas and inspect `artifacts.produce` → `consume` / `merge`, **ambiguous artifact names** (produced by two parallel ancestors without explicit disambiguation/merge), **orphan artifact** (`consume` with no ancestor producer), and **job hooks** (`pre`, `post`, `onSuccess`, `onFailure`). | Control-flow `needs` edges stay distinct from dashed artifact-handoff edges (with pill labels like `diff.patch`, `merge: json-merge`). Unmatched `consume` renders amber `orphan artifact: <name>`; ambiguous multi-producer artifacts are explicitly flagged for disambiguation/merge. Job hooks attach as compact header/footer anchor chips on `job:<id>` (never cluttering the step spine) and open cleanly in the inspector. |
| S-457.5 | Collapse/expand `job:<id>` groups, press `Enter` to **drill in** and `Escape` to return; add a **second job** to an existing single-job workflow; then re-render repeatedly and switch locale **EN ↔ RU** (and toggle live metrics). | Logical step identities remain **stable** across the **single-to-multi-job transition** (preserving selection, validation links, and YAML focus). With pinned layout version, dimensions, spacing, and declaration-order tie-breaking, geometry is **byte-identical across repeated renders, locale changes, and metric updates**. Zero `(x, y)` coordinates appear in YAML. |

## References

- [ADR-0072](../../adr/0072-visual-workflow-studio.md) (`P0.2`, `§4.2–§4.3`), [ADR-0064](../../adr/0064-distributed-execution-plane-and-project-nodes.md)
- [S-431](./S-431-async-webhook-ingress-and-ci-recovery.md), [S-433](./S-433-platform-app-events-and-gitops-incident-remediation.md)
