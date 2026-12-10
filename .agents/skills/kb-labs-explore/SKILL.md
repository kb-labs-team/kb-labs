---
name: kb-labs-explore
description: Discover the services, plugins, commands, and configuration in a KB Labs installation. Do not use for ordinary code search.
user-invocable: true
---

# Explore a KB Labs installation

Identify the installation or project the user means, then inspect only the parts relevant to their question. Start with the installed launcher's status and CLI help:

```bash
kb-create status
kb --help
kb marketplace plugins list
```

Use command-specific `--help` for details and report unavailable commands rather than guessing. A development checkout may use `pnpm kb` and its own `kb-dev` configuration; inspect the repository instructions before invoking it. For service failures, use `kb-labs-service-diagnostics` if available, or inspect structured logs.

User project configuration and generated platform state have different owners; consult the applicable configuration and install documentation before interpreting or changing either. Do not expose secrets. Do not assume fixed ports, routes, paths, or installed plugins: report what the selected installation actually shows.
