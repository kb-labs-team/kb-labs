---
id: S-391
title: Network resilience, corporate proxy isolation, reverse-proxy forwarding, and MCP protocol faults
persona: platform-operator
area: gateway
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api, studio, agent]
---

## Goal

Operators and developers running KB Labs behind busy ports, corporate HTTP proxies, flaky npm or Marketplace Registry connections, or reverse proxies receive actionable diagnostics, preserve loopback isolation and forwarded origin metadata, reconnect live streams cleanly, and observe strict MCP protocol error contracts without spurious HTTP `500` wrappers.

## Prerequisites

- [ ] Node.js 22+ and a built `kb-create` launcher binary and workspace CLI or installed platform root.
- [ ] Local fault-injection fixtures for an occupied TCP port, an HTTP/HTTPS proxy server, an upstream npm/Registry stub (timeout, `502`, `404`, mid-stream drop), and a reverse proxy terminating HTTP/HTTPS with `X-Forwarded-Host` and `X-Forwarded-Proto`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-391.1 | Bind a dummy listener to TCP port `4000` (record its PID), then run `kb-create install --json --platform-root <root>` targeting the default Gateway origin without `--gateway-url`; separately start a workspace dev stand via `scripts/dev-stand.sh start --net-offset 0` while `4000` is occupied. | `kb-create install` fails closed with typed error code `KB_INSTALL_PORT_IN_USE`, non-zero exit code, the conflicting port/origin and owning PID diagnostic when detectable, and actionable guidance to free the port or pass `--gateway-url http://127.0.0.1:<free-port>`. `scripts/dev-stand.sh` / `kb-dev` reports the port conflict clearly and points to a distinct `--net-offset <N>` rather than hanging or silently binding another port. |
| S-391.2 | Export `HTTP_PROXY=http://127.0.0.1:<proxy-port>`, `HTTPS_PROXY=http://127.0.0.1:<proxy-port>`, and `NO_PROXY=localhost,127.0.0.1,::1`, then run `kb-create install` or `kb marketplace install` against a local registry and interact with the local Gateway (`http://127.0.0.1:<gateway-port>`) and Host. Also test with `NO_PROXY` unset for loopback calls. | External package/registry requests honor `HTTP_PROXY`/`HTTPS_PROXY` when configured and record proxy traffic in the fixture proxy log, while loopback calls to `localhost`, `127.0.0.1`, and `::1` (Gateway, Host, State, local Registry) bypass the proxy cleanly with zero proxy-intercepted loopback requests and no secret proxy credentials leaked in logs or JSON envelopes. |
| S-391.3 | Point the Marketplace or `kb-create` npm/Registry source at a fault-injecting upstream returning (a) TCP/header timeout, (b) HTTP `502`, (c) HTTP `404`, and (d) mid-stream tarball truncation; then run `kb-create install --offline --json` and `pnpm install --offline` with an uncached artifact. | Each fault fails cleanly with a typed diagnostic (`KB_INSTALL_APPLY_FAILED`, `KB_MARKETPLACE_INSTALL_FAILED`, or `KB_INSTALL_OFFLINE_ARTIFACT_MISSING`) identifying the failing package/source, HTTP status or fault class, and recovery hint (no corrupted half-extracted package left active, no infinite hang). `--offline` never performs an outbound network request and reports the missing cached artifact honestly with remediation guidance to re-run online or populate the cache. |
| S-391.4 | Serve Studio and Gateway behind a reverse proxy on a custom port (for example `https://kb.example.test:8443`) forwarding `X-Forwarded-Host: kb.example.test:8443` and `X-Forwarded-Proto: https` with `KB_API_BASE_URL="/api/v1"` and `KB_EVENTS_BASE_URL="/events"`; trigger a transient WS/SSE disconnect and restore the upstream. | Studio injects relative `KB_API_BASE_URL="/api/v1"` and `KB_EVENTS_BASE_URL="/events"` in `window.__KB_STUDIO_CONFIG__`, preserves the forwarded scheme, hostname, and custom port across API redirects, webhook callback URLs, and same-origin requests, never leaks internal `http://127.0.0.1:4000` origins to the browser, and automatically reconnects SSE/WS streams with bounded backoff and resumed live updates once the proxy upstream returns. |
| S-391.5 | Send negative MCP Streamable HTTP requests directly through the real Gateway endpoint: (a) `POST /api/v1/mcp` (or project MCP route) without `Accept: application/json, text/event-stream`, (b) `tools/call` for an unknown tool name, and (c) malformed JSON body with invalid syntax. | Gateway preserves protocol-accurate responses with zero HTTP `500` / `KB_RUNTIME_UNEXPECTED` wrappers: case (a) returns HTTP `406` with the JSON-RPC error stating the client must accept both `application/json` and `text/event-stream`; case (b) returns a valid JSON-RPC error object identifying the unknown tool; case (c) returns HTTP `400` with a structured parse error envelope and clean Gateway/Host logs. |

## Dependencies

- [tools/kb-create/v2/contracts/error.go](../../../tools/kb-create/v2/contracts/error.go) defines `KB_INSTALL_PORT_IN_USE` and `KB_INSTALL_OFFLINE_ARTIFACT_MISSING`.
- [tools/kb-create/v2/marketplace/bootstrap.go](../../../tools/kb-create/v2/marketplace/bootstrap.go) governs `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` propagation during Marketplace bootstrap.
- [services/gateway/app/src/studio/static.ts](../../../services/gateway/app/src/studio/static.ts) injects `window.__KB_STUDIO_CONFIG__` (`KB_API_BASE_URL`, `KB_EVENTS_BASE_URL`).
- [services/gateway/app/src/__tests__/project-routing.test.ts](../../../services/gateway/app/src/__tests__/project-routing.test.ts) verifies MCP Streamable HTTP `406` preservation and forwarded host/proto routing.
- [S-380](S-380-cloud-edge-and-registry-hardening.md) and [S-381](S-381-internal-daemon-ws-mcp-and-studio-perimeter.md) cover cloud edge and internal Gateway/WS/MCP perimeter hardening.
