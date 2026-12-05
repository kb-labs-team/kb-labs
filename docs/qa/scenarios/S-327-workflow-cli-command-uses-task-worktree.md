---
id: S-327
title: Workflow plugin CLI steps use the selected workspace
persona: solo-developer
area: workflows
priority: P1
status: planned
release: false
modes: [local]
surfaces: [cli]
---

## Goal

Run an installed plugin CLI command against the task worktree selected for a workflow step.

## Preconditions

- The project has an installed plugin with a CLI command declared in its manifest.
- The command can report its working directory or write a deterministic relative file.

## Steps

| # | Action | Expected |
|---|---|---|
| S-327.1 | Run a workflow step with `uses: command:<manifest command path>` and a task worktree. Pass flags directly in `with`, then repeat with CLI input fields `argv` and `flags`. | Both invocations execute the plugin handler in the task worktree. The CLI input `cwd` defaults to that worktree, and a relative output file appears there rather than in the owning project root. |
| S-327.2 | Run the same command without a task worktree, with a workspace path supplied to the workflow runner. | The handler and CLI input use the supplied workspace path. |
| S-327.3 | Repeat with an explicit `cwd` in the CLI input fields. | The explicit CLI input `cwd` is preserved, and the plugin handler still executes in the selected task worktree. |
