---
name: tool-kb-dev
description: Manage KB Labs local services with kb-dev: start, stop, status, health, and logs.
globs:
  - "tools/kb-dev/**"
  - "**/devservices*.yaml"
  - ".kb/devservices*.yaml"
  - ".kb/devservices.stand.yaml"
  - "scripts/dev-stand.sh"
---

# kb-dev

Use `kb-dev`, not `node <service entrypoint>`, to run local services.

For the workspace development stack, use `scripts/dev-stand.sh`, which selects
`.kb/devservices.stand.yaml` and passes an explicit network offset:

```bash
scripts/dev-stand.sh setup --net-offset 0
scripts/dev-stand.sh start --net-offset 0
scripts/dev-stand.sh status --net-offset 0
```

For direct `kb-dev` calls, pass both `--config .kb/devservices.stand.yaml` and
`--net-offset <N>` to `start`, `restart`, or `ensure`; use the same offset for
status and logs so they inspect the intended stand.

Useful read-only operations:

```bash
kb-dev status --json
kb-dev health
kb-dev logs <service>
kb-dev doctor
```

- The workspace stand config is `.kb/devservices.stand.yaml`; it may not exist in a fresh checkout until prepared.
- Resolve parallel-worktree conflicts with a network offset, not by changing configured ports.
- `stop` and `status` do not need start flags. Logs and state live under `.kb/logs/tmp/` and `.kb/tmp/`.
