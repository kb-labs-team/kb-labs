---
name: worktree-isolated-stack
description: Run a KB Labs backend and Studio stack from an isolated worktree without colliding with another local stack.
globs:
  - ".claude/worktrees/**"
  - ".kb/devservices*.yaml"
  - "scripts/lib/ports.mjs"
  - "infra/port-registry.yaml"
---

# Isolated worktree stack

Use this workflow when the current checkout is a Git worktree or another KB Labs stack may already be running.

## Start safely

1. Build the affected workspace first:

```bash
kb-devkit run build --affected
```

2. Pick a non-zero network offset not used by another active worktree. Do not edit service ports.

3. Use the workspace stand and keep its offset consistent on every operation:

```bash
scripts/dev-stand.sh start --net-offset <N>
scripts/dev-stand.sh status --net-offset <N>
./tools/kb-dev/kb-dev logs <service> --config .kb/devservices.stand.yaml --net-offset <N>
```

The stand uses `.kb/devservices.stand.yaml`; if it is absent, follow the local development stand setup instructions rather than inventing a config.

## Rules

- `scripts/dev-stand.sh` passes the stand config and network offset to `kb-dev`; direct `start`, `restart`, and `ensure` calls require both flags.
- Keep the selected offset consistent for the worktree. Mixing offsets creates an incoherent stack.
- If a port is busy, inspect running projects/services and choose another offset; never change `devservices*.yaml` port assignments.
- Stop only the stack belonging to the current worktree before changing offsets or removing its runtime state.
- Use `kb-dev status --json` and `kb-dev health` to verify the intended instance, not merely that some localhost port responds.
