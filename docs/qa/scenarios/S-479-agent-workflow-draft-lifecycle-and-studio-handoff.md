---
id: S-479
title: Agents — Workflow draft lifecycle, final-digest approval and Studio handoff
persona: solo-developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio, cli, agent]
---

## User value

As an automation engineer I can ask the agent to draft or fix a workflow, review its step spine, validation and permissions right in the conversation, approve the exact final digest, refine it in Visual Workflow Studio (`ADR-0072`), and execute only explicitly approved revisions.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` and `@kb-labs/workflow-studio` enabled.
- [ ] A fixture workflow repository containing a valid workflow and a failing workflow run.

## Steps

| # | Action | Expected |
|---|---|---|
| S-479.1 | Ask the agent in Studio to create a workflow summarizing a failed CI run. Inspect the draft card in chat and open `Right Inspector` for YAML/diff. | Chat displays a compact `step-spine` card (steps, trigger summary, schema validation, derived permissions) without embedding a duplicate `reactflow` graph. No workflow is saved, no trigger is enabled, and no `AutomationGrant` is created automatically (`S-468.10`). |
| S-479.2 | Approve the exact `finalDigest` (`baseDocumentHash` + `finalDigest`), then edit a step or expression before saving. | Material edits immediately invalidate `approvedDigest` and require a fresh explicit human approval of the new final digest (`ADR-0072:218–229`). Permission widening requires separate explicit authorization. |
| S-479.3 | Click **Open in Studio**, save the approved revision in Visual Workflow Studio (`/p/workflows/studio/...`), and trigger one authorized manual run. | Navigation stays in SPA with the revision-bound draft reference intact. Triggers remain disabled unless configured separately. Manual run executes only the saved approved revision (`S-468.10`). Concurrent external edits trigger `409` conflict reconciliation rather than overwriting. |
| S-479.4 | Inspect a workflow run card returned by the agent and compare the run actions. | The card links directly to `/p/workflows/runs/:runId` and exposes the three distinct `ADR-0072` commands (`Replay original`, `Run again`, `Rerun from here`) — never an ambiguous single "Repeat" action. |
| S-479.5 | Ask `kb agent run --tool-policy=ask` from CLI to draft and validate a workflow YAML without approving execution. | CLI produces the validated draft, `baseDocumentHash`, `finalDigest` and derived permissions summary. No trigger is enabled and no unapproved revision executes. |
| S-479.6 | Ask the agent (in Studio and CLI) to produce/validate drafts containing (a) invalid YAML syntax, (b) a step referencing an unknown `needs` ID, (c) a cyclic step dependency, and (d) a revision expanding permissions over `baseDocumentHash`. | `WorkflowDraftCard` and CLI output report exact validation errors (line/field/step ID), block approval until schema-valid, and highlight every newly added permission explicitly in a permission diff. |
| S-479.7 | While holding an approved draft based on `baseDocumentHash: H1`, modify and save the workflow externally to `H2`, then attempt to save the agent's draft in Studio. | Save rejects with `409` conflict without clobbering `H2`, presenting explicit reconciliation (`Reload latest`, inspect diff against `H2`, re-approve new `finalDigest`) before any write succeeds. |
| S-479.8 | From a completed/failed workflow run card, exercise all three `ADR-0072` commands: `Replay original`, `Run again`, and `Rerun from here`. | Each command routes to the exact `ADR-0072` endpoint/dialog with a distinct confirmation summary and observable run metadata proving whether the historical revision, current saved revision, or resumed failed step executed. |

## References

- [ADR-0072](../../adr/0072-visual-workflow-studio.md)
- [ADR-0073](../../adr/0073-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-468](./S-468-agent-platform-outcomes.md)
