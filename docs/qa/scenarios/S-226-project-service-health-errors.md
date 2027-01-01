---
id: S-226
title: Project runtime — report startup and service health failures as typed errors
persona: platform-developer
area: platform-core
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [api]
---

## Goal

Diagnose a project runtime that rejects its host identity or has a declared health endpoint that is unhealthy or unreachable.

## Steps

| # | Action | Expected |
|---|---|---|
| S-226.1 | Request `GET /api/v1/projects/<project-id>/<service-id>/health` when the declared health endpoint reports an unhealthy status or cannot be reached | Gateway returns HTTP 502 with the catalogued `KB_PROJECT_RUNTIME_START_FAILED` UX error envelope. The message identifies the project service, and the hint gives `kb logs query --source <service-id> --level error --limit 20` as the next command. |
| S-226.2 | At the host-to-runtime boundary, start the runtime with a canonical project root and an ID that does not derive from that root | The runtime argument parser rejects startup before binding; its unit test verifies the identity mismatch, and the host boundary returns the separate catalogued `KB_PROJECT_RUNTIME_IDENTITY_MISMATCH` error without a raw stack. This is a non-release internal defense case. |
| S-226.3 | Start a project runtime whose co-located service modules request ephemeral ports, then request runtime health | Until the host receives a valid IPC address, the runtime stays `starting` and sends no token-authenticated HTTP health probe. It reaches `ready` only after the module has bound and published its loopback address and the health probe succeeds; health reports every configured module `up`, with no reserve-then-bind port handoff. This is a non-release internal startup reliability case. |
| S-226.4 | Request host active work while a project runtime is starting or restarting and its IPC address is not ready | The host waits for that runtime's readiness before querying it; it never sends an authenticated request to port `0`. A successful response includes that runtime's active work. A failed startup returns the existing unavailable response. |
| S-226.5 | Configure a co-located module with a non-loopback or non-TCP service transport, then start the host | Startup rejects non-loopback, port-zero, or non-TCP configuration before module setup. A configured fixed TCP route is accepted only when its exact numeric loopback bind host and port match the routed address, including the network offset; DNS aliases and mismatched loopback addresses are rejected, and published IPv6 loopback URLs keep brackets around the literal; with no configured route, the module binds an ephemeral loopback port. |
| S-226.6 | Keep a Studio chat open during a cold plugin installation in an in-process runtime. Query the chat while npm is running. Delay health responses, then repeat with persistent failure. | The chat stays responsive throughout installation. Slow probes do not overlap. The original failure threshold still applies to an unresponsive runtime, even with an active request. A healthy response resets consecutive failures. |


## Pass criteria

The project router uses the service manifest's declared health endpoint for every project service. Failures return one catalogued UX error; healthy responses return the service health payload in the shared success envelope. Runtime startup validates its host-passed project identity before binding. Co-located runtime modules bind their own ephemeral loopback addresses and publish those addresses before the runtime becomes ready; health and active-work requests wait for valid addresses. Incompatible non-loopback or non-TCP internal binds fail before setup.
