---
id: S-469
title: Worker pool respects the host authentication mode
persona: platform-operator
area: platform
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [cli, studio, api, agent]
---

## Goal

An operator running a local host can use the installed plugin tools through MCP in a worker pool, while secured hosts and workers with uncertain authentication settings retain their authorization boundary.

## Steps

| # | Action | Expected |
|---|---|---|
| S-469.1 | Start a worker from a host configured for local deployment and local MCP authentication with an internal transport credential, then inspect the worker's authentication environment. | The worker retains local MCP mode without acquiring a secured-mode override. The internal credential is absent from the worker environment. |
| S-469.2 | Start a worker with an internal transport credential and secured, missing, or conflicting host authentication settings. | The worker receives a secured-mode override and the internal credential remains absent. |
| S-469.3 | Start a worker with explicit secured topology and local deployment and MCP settings. | The worker remains secured and the internal credential remains absent. |
| S-469.4 | Submit a Studio Ask run through the worker pool, wait for the HTTP acknowledgement, then answer the Activity prompt. Keep a second client subscribed and check the final response. | The operator can answer while the worker still has its scoped IPC lease. Both clients receive the result once. Completion, cancellation and timeout release the worker and its lease. |

## Source

The host supplies deployment and MCP modes to the project runtime. The worker pool constructs a sanitized environment before starting the plugin worker.
