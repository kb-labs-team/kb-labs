---
id: S-045
title: MCP — Connect to a project tool catalog
persona: solo-developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [agent, api]
---

## Goal

An agent client connects to the selected project's MCP endpoint, discovers that project's available command tools, and reads project diagnostics over Streamable HTTP.

## Prerequisites

- [ ] Host running and project registered; the project MCP runtime is enabled.
- [ ] The selected project has the `commit` plugin installed and at least one plugin command manifest.
- [ ] For S-045.12, the selected project has a user cron named `journey-cron` in the disabled state.
- [ ] In secured mode, a valid gateway bearer token is available to the agent client.

## Steps

| # | Action | Expected |
|---|---|---|
| S-045.1 | Send JSON-RPC `initialize` to `POST /api/v1/projects/$PROJECT_ID/mcp` with protocol version `2025-03-26`, empty capabilities, and client info | When the project runtime is reachable, HTTP 200 returns the JSON-RPC result (as JSON or a Streamable HTTP event stream) with `result.protocolVersion: "2025-03-26"`. If the project runtime cannot be reached, HTTP 502 returns the shared `{ok:false,error}` envelope with `KB_PROJECT_RUNTIME_START_FAILED`, a correlation ID, and its catalogue-provided hint. |
| S-045.2 | Send JSON-RPC `tools/list` to the registered project endpoint in the installed runtime's default enabled service configuration (`DEFAULT_PROJECT_MODULES` in `@kb-labs/project-runtime-app`) | The result includes plugin tools declared by the selected project's plugin manifests, service tools declared by each service in the default enabled set, and `kb-labs__mcp_diagnostics`; every listed tool has an object `inputSchema`. The workflow tool `workflow__workflow_run` is present in this default enabled configuration. The catalog contains exactly the service tools generated from `DEFAULT_PROJECT_MODULES`. Calling an enabled GET service tool puts path arguments in the route and remaining arguments in the query, without a request body; a request body is sent only when the declared route has a body schema. Plugin tool names use the sanitized manifest plugin id, followed by `__` and the command path with spaces replaced by underscores. |
| S-045.3 | Call `kb-labs__mcp_diagnostics` with empty arguments | The JSON-RPC result is not marked `isError` and its text content includes `loaded cleanly`. |
| S-045.4 | In local mode under default `gateway.access.localMcpAuth: "required"`, send `initialize` without `Authorization`, then mint a local personal API token (`POST /auth/tokens` / `kb auth tokens`) and repeat `initialize` and `tools/list` with `Authorization: Bearer <token>`. | The unauthenticated request fails closed with HTTP 401 (`KB_AUTH_REQUIRED`, no fallback to `local-admin`). With the local token, `initialize` and `tools/list` return HTTP 200 and the selected project's catalog from the enabled service capability set and plugin manifests. Setting `gateway.access.localMcpAuth: "optional"` explicitly permits tokenless loopback MCP requests. |
| S-045.5 | In secured mode, call `tools/list` first without a bearer token and then with an invalid bearer token | Both requests return HTTP 401 with `{ok:false,error}` containing the ADR-0049 `KB_AUTH_REQUIRED` envelope, a correlation ID, and login hint; neither returns a tool catalog. |
| S-045.6 | In secured mode, call `tools/list` at the registered project endpoint with a valid user access token obtained from the secured API | HTTP 200 returns the project's tool catalog; the same token accepted by secured REST routes authenticates project MCP. |
| S-045.7 | Call project MCP with a previously valid user token after its account is disabled, then after its session family is revoked | The disabled account returns HTTP 401 with `KB_AUTH_USER_INACTIVE`; the revoked session returns HTTP 401 with `KB_AUTH_SESSION_REVOKED`. The gateway does not forward stale user identity to the project runtime. |
| S-045.8 | In secured mode, call `tools/list` at the registered project endpoint with a valid machine access token obtained from the gateway | HTTP 200 returns the project's tool catalog using the machine identity resolved by the gateway. |
| S-045.10 | In secured mode, send the opaque host-registry credential issued by `/hosts/register` to the registered project MCP endpoint | HTTP 401 returns the catalogued `KB_AUTH_MCP_CREDENTIAL_REQUIRED` envelope and a correlation ID. Its catalogue hint identifies the user or machine access credential MCP accepts and explains that a host-registration credential is for host connections. |
| S-045.11 | Start the real project runtime with the workflow service manifest omitted from its enabled module set, then send JSON-RPC `tools/list` to its MCP endpoint | The served service-tool names exactly equal the generated MCP service tools for the runtime's loaded manifests, and contain no `workflow__*` tool. |
| S-045.12 | Prepare the isolated Project A fixture with disabled user cron `journey-cron`. Use the CLI through its public Project A workflow route to enable it, then use Project A MCP `tools/list` and `workflow__workflow_crons_disable` with `{ "id": "journey-cron" }`; repeat with MCP enable and CLI disable. Try missing and empty IDs through both interfaces, then read `kb workflow crons list --json`. Also return the same malformed HTTP 502 body from the Gateway to each interface. | The invalid IDs return `KB_RUNTIME_INPUT_INVALID` and leave the fixture disabled. CLI and MCP pass the same registered Project A ID and return `{ "id": "journey-cron", "enabled": <state> }` for each change to the same stored schedule; neither client independently selects a project from its process cwd or another selector. CLI goes through `/api/v1/projects/{projectId}/workflow/crons/{id}/{enable|disable}`; MCP goes through public `/api/v1/projects/{projectId}/mcp` and the project host's local workflow transport. The host mounts the operation under the manifest prefix once, so Gateway forwards CLI requests to `/api/v1/crons/{id}/{enable|disable}`. When the service returns typed failures such as missing cron or plugin read-only, the shared operation boundary preserves their code, message, hint, details, and correlation ID. A malformed Gateway 502 returns `KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE` from both interfaces with the same status, request stage, and public Gateway URL details. MCP schema exposes `id` as a required non-empty string; presentation-only `json` is not sent to the service. |
| S-045.13 | Register Projects A and B with different plugin tools; request `tools/list` from A, B, and an unregistered project ID | A and B catalogs contain only the tools available in their respective project runtimes. The unregistered ID returns `KB_PROJECT_UNKNOWN`, exposes no catalog, and does not start a runtime. |
| S-045.14 | Call `workflow__workflow_defs_view` for a standalone workflow with dependent jobs, a shell step with `continueOnError: true`, and a workspace patch step. | The definition includes a bounded execution summary with job dependencies, ordered step names and kinds, effective continuation behavior and implementation references for the worker and run coordinator. Workspace patch failures stop execution even when continuation is requested. Commands, input values, environment variables and secrets are absent from the summary. |
| S-045.15 | In a project with the standard standalone healthcheck, request its JSON definition through project MCP. | The ordered check job shows optional Lint and required Test. The complete summary names the worker and coordinator source files without exposing shell commands or environment values. |
