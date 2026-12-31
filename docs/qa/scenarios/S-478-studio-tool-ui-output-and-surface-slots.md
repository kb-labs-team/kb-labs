---
id: S-478
title: Studio — Default UIOutput transport and opt-in plugin surface slots
persona: plugin-developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio, api, agent]
---

## User value

As a plugin or platform developer I can return structured `UIOutput` blocks with safe relative links by default (and opt-in rich interactive components via `StudioSurfaceDescriptor` when needed) without coupling core packages, Studio, or `@kb-labs/agents` to domain plugins.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` and a test plugin exposing one `manifest.studio.surfaces` entry (`propsVersion: 1`) and one MCP tool returning both `UIOutput` and `_meta.kbSurface`.
- [ ] A second untrusted/disabled plugin and an external MCP server attempting to emit a forged `ownerId: "studio-core"` surface.

## Steps

| # | Action | Expected |
|---|---|---|
| S-478.1 | Call an MCP tool returning `structuredContent.ui` (`UIOutput[]`) and a relative domain link (`/observability/logs?source=worker`), complete the turn, and reload the chat. | `UIOutput` and the validated relative destination survive `services/mcp` → `core/platform` (opaque bounded payload, zero dependency on `@kb-labs/plugin-contracts`) → `core/runtime` → `plugins/agents/src/mcp/client/mcp-tool-pack.ts` → `ToolUseStep`. They render natively in Studio and after reload without polluting model-facing text. |
| S-478.2 | Call a tool from the trusted plugin returning `_meta.kbSurface` (`schema: "kb.studio-surface/1"`, `provider: "plugin"`, matching `ownerId` and `propsVersion: 1`). Invoke `bridge.openInspector(descriptor)` from the inline card, open a second plugin surface tab, and switch between core and widget tabs. | `shared/http` (`manifestToStudioRegistryEntry`) projects `surfaces` without any agent-specific fields (`no agentChat / intents`). `SurfaceContainer` verifies Trust Gate, `propsVersion`, and live `auth.permissions` via `canOpenPluginSurface()` before loading the MF module inside `ProjectScopeProvider` + `PluginScopeProvider` + `SurfaceErrorBoundary` for both `inline` and `inspector` placements. `bridge.openInspector(descriptor)` docks the surface into a side inspector widget tab with `placement: "inspector"`, multiple plugin surfaces coexist as separate tabs in the inspector without coupling `@kb-labs/agents` to domain plugins, `useStudioSurface()` returns typed props, and `onAction` maps strictly to draft-only composer insertion in chat. |
| S-478.3 | Call a tool on a shared built-in MCP server whose dispatch metadata belongs to producer A, attempting to emit a surface claiming `ownerId` of producer B or `provider: "host"` (`"studio-core"`). Repeat from an external MCP server. | Server derives producer identity from **trusted tool registration and dispatch metadata** (never shared `serverId` or arguments) and drops any mismatched descriptor before persistence. External routes (`https://`, `javascript:`, `//`) and payloads exceeding `64 KB` or depth `8` are rejected cleanly. |
| S-478.4 | Switch projects while permissions are loading (`auth.isProjectPermissionsLoading`), then revoke `plugin:<id>:access` or `requiredPermissions` and reopen the chat. Also trigger a runtime throw inside the widget. | While permissions load, `SurfaceContainer` holds a skeleton without flashing stale cross-project content (`S-403.4`). When access is denied or revoked, `SurfaceFallbackCard` renders a **data-free** status with zero leaked counts, names, or `fallback.summary` fields and makes no remote MF bundle request. Runtime throws are isolated by `SurfaceErrorBoundary` without crashing the chat. |
| S-478.5 | Emit a `_meta.kbSurface` with `propsVersion: 99` (unsupported by installed manifest `propsVersion: 1`), plus malformed/non-object `meta.kbSurface`, cyclic/deep (`> 8` levels), and oversized (`> 64 KB`) `structuredContent`. | Version mismatch renders `SurfaceFallbackCard` with a clean version-mismatch notice (never mounts a remote widget with incompatible props). Malformed, oversized, or overly deep payloads are dropped/truncated at the transport boundary with structured diagnostics while preserving readable model text and keeping the chat intact. |
| S-478.6 | Open a chat rendering a mounted plugin surface, then revoke the user's permission or disable/uninstall the plugin in the project and trigger a live auth refresh or reopen the chat. | The active surface unmounts cleanly and transitions to a data-free `SurfaceFallbackCard` with zero leaked fields and zero uncaught console or render crashes. |
| S-478.7 | Return `UIOutput` links containing `javascript:alert(1)`, `https://evil.example/phish`, `//evil.example/path`, and `/p/workflows/../../etc/passwd`. | Every non-allowlisted or traversal destination is rejected/stripped at validation before persistence and never rendered as a clickable `href` or passed to SPA navigation. |
| S-478.8 | Inside a mounted plugin surface widget, invoke `SurfaceHostBridge` action to insert a follow-up prompt into the composer while unsent text is already present in the composer. | The bridge can only propose/insert draft text (never auto-sends a turn, never executes a tool, never grants permissions) and either appends cleanly or asks before replacing the existing unsent draft. |
| S-478.9 | From a mounted plugin surface, report ephemeral attention through `bridge.onAttentionChange('needs_input' \| 'needs_approval' \| 'idle')`, switch or close widget tabs, emit stale callbacks from a previous mount generation, and switch chats/projects. | The bridge carries semantic state only (no plugin-supplied label text). The host owns localized copy, ARIA announcements, mount-generation binding, deduplication, deterministic priority (`needs_approval > needs_input > idle`), and automatic cleanup on unmount, crash, widget close, chat switch, or project switch. The signal never auto-opens panels, executes tools, or grants approvals; persistent attention across closed tabs/reloads uses Activity Interactions (`S-355.7`). |

## References

- [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md)
- [ADR-0073](../../adr/0073-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-403](./S-403-plugin-rbac-and-capability-scoping.md)
