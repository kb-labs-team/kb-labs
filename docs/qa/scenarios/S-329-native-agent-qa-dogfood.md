---
id: S-329
title: Workflow — run an agent task and QA in one task workspace
persona: solo-developer
area: workflow
priority: P1
status: planned
release: false
modes: [local]
surfaces: [cli]
---

## Goal

A developer runs a coding-agent task and the QA test task in sequence through
native workflow CLI steps, then inspects their structured outputs in workflow
history.

## Prerequisites

- [ ] A registered local project has the workflow, agents, and QA plugins available.
- [ ] The project has a configured LLM adapter for agent execution.
- [ ] A workspace adapter provisions an isolated task worktree for workflow runs.
- [ ] Workflow command steps use the selected task worktree, as covered by S-327.
- [ ] The selected project has a `test` task supported by its `kb-devkit` configuration.
- [ ] If review is requested, the review plugin is installed.
- [ ] The selected project's QA plugin and workflow configuration are available in the owning project.

## Steps

| # | Action | Expected |
|---|---|---|
| S-329.1 | Copy `services/workflow/examples/native-agent-qa-dogfood.yml` into `.kb/workflows/` and run `kb workflow lint` | The `native-agent-qa-dogfood` workflow validates. It requires a task description and defaults the optional review input to false. Its steps resolve to the manifest paths `agent run`, `qa run`, and (when enabled) `review run`, plus the declared `builtin:workspace-patch` step. |
| S-329.2 | Run `kb workflow run --workflow-id=native-agent-qa-dogfood --input '{"task":"<task description>","run_review":false}'`, wait for completion, and inspect `kb workflow runs view <runId> --json=all` | The `agent` step records its JSON result. After it succeeds, the `workspace-patch` step captures the task worktree; only then does `qa` run the `test` task with JSON output and record the task results. QA succeeds only when DevKit reports at least one scheduled task; an empty selection fails with `KB_RUNTIME_INPUT_INVALID` and remains visible in the step output. Both steps use the same isolated task worktree. If agent execution fails, the workflow is failed and QA is not run. If QA fails or reaches its configured timeout, the workflow remains failed with the original QA error visible, and the already captured agent patch remains available as a workflow artifact. |
| S-329.3 | Run the workflow with `run_review` set to `true`, then inspect the run record | The `review` command runs after successful QA and its structured report is recorded. If review returns a command failure, the workflow run is failed and the failure is visible in the run record. |
| S-329.4 | Run the workflow with review disabled and inspect the terminal run using `kb workflow runs view <runId> --json=all` | Immediately after successful agent execution, `builtin:workspace-patch` exports that point-in-time task worktree through the configured workspace adapter and stores a binary-safe Git patch as a workflow artifact. Its step output contains the artifact key, base commit, changed file list, byte size, and SHA-256. The patch applies to the recorded base commit and reproduces tracked edits, non-ignored additions and deletions, file mode changes, and binary file contents. Ignored files are excluded, including project-local Git exclusions. The artifact is the agent result before QA; files created or modified by the QA test task are not included. Export uses the run’s owning project, preserves the task tree through daemon restart, and does not execute repository-configured Git helpers. A redirected artifact directory or missing original base fails the step. Worktrees containing submodules or embedded Git repositories fail capture because their contents require separate patches. Export is scoped to the trusted owning project root, full owner run ID, and workspace ID; a mismatched project, owner run, or worktree path fails without creating an artifact. Legacy worktrees with no verifiable owner remain available for manual recovery but cannot be exported. If export or artifact storage fails, the step and workflow fail with an actionable error and the worktree remains available for debugging. |
| S-329.5 | From a detached checkout whose `HEAD` differs from the default branch, run the dogfood workflow with job `target.sourceRef: HEAD` and inspect the run workspace | The isolated workspace starts at the owning project's detached `HEAD` commit rather than the adapter's default branch. The ref selects the workspace's source commit and is not forwarded as an execution target to the agent command. |
| S-329.6 | In a parent workflow with `target.sourceRef: HEAD`, edit a tracked file, then invoke a child workspace workflow once without a source ref and once with `HEAD`; also try a different ref | Both children inherit the parent's persisted workspace, owner, and source commit and see the edit without materializing another workspace. A child requesting a different source ref fails with `KB_WORKSPACE_PATCH_BASE_MISMATCH` before its first step. |
