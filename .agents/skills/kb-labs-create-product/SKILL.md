---
name: kb-labs-create-product
description: Create a KB Labs service or product such as an HTTP API, daemon, or worker. Use kb-labs-create-plugin for plugins; do not use for adding routes to an existing service.
user-invocable: true
argument-hint: "[service-name]"
---

# Create a KB Labs service

Determine the service's purpose, kind, runtime dependencies and intended deployment from the request. Ask only for consequential details that cannot be inferred. For user-visible behavior, follow the repository's case-first workflow and product decisions.

Inspect an appropriate existing service under `services/`, the current observability contracts and `templates/product-template` before choosing a structure. Reuse platform types and the shared HTTP, logging, health and metrics facilities where applicable; verify the required endpoints and bootstrap APIs against the chosen runtime. Do not copy a partial bootstrap or assume every worker is an HTTP server.

For workspace development, use the [local development stand](../kb-labs-dev-stand/SKILL.md), backed by `.kb/devservices.stand.yaml`. Configuration under `.kb/` may be absent in a fresh checkout. A service's command is run by the supervisor; do not launch the entry point directly. For example, after registering `my-service` in the stand configuration:

```bash
scripts/dev-stand.sh start --net-offset 0
./tools/kb-dev/kb-dev status --config .kb/devservices.stand.yaml --net-offset 0
```

Replace the service and configuration with the actual values and select a suitable network offset. Build in the workspace's documented dependency order, run focused tests, and verify the service's declared health, readiness, observability and shutdown behavior where applicable. Report any unavailable deployment mode or unverified integration.
