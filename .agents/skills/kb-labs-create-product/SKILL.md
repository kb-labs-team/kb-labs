---
name: kb-labs-create-product
description: Create a KB Labs service or product such as an HTTP API, daemon, or worker. Use kb-labs-create-plugin for plugins; do not use for adding routes to an existing service.
user-invocable: true
argument-hint: "[service-name]"
---

# Create a KB Labs service

Determine the service's purpose, kind, runtime dependencies and intended deployment from the request. Ask only for consequential details that cannot be inferred. For user-visible behavior, follow the repository's case-first workflow and product decisions.

Inspect an appropriate existing service under `services/`, the current observability contracts and `templates/product-template` before choosing a structure. Reuse platform types and the shared HTTP, logging, health and metrics facilities where applicable; verify the required endpoints and bootstrap APIs against the chosen runtime. Do not copy a partial bootstrap or assume every worker is an HTTP server.

For workspace development, register and run the service through `kb-dev` using the active service configuration and the repository's port allocation policy. Configuration under `.kb/` is machine-local and may not exist in a fresh checkout. A service's command is run by the supervisor; do not launch the entry point directly. For example, once `my-service` is registered in the prepared configuration:

```bash
kb-dev start my-service --config .kb/devservices.dev.yaml --net-offset 0
kb-dev status --config .kb/devservices.dev.yaml
```

Replace the service and configuration with the actual values and select a suitable network offset. Build in the workspace's documented dependency order, run focused tests, and verify the service's declared health, readiness, observability and shutdown behavior where applicable. Report any unavailable deployment mode or unverified integration.
