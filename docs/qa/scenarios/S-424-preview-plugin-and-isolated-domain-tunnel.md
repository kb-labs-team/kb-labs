---
id: S-424
title: Explicit preview plugin and isolated registrable domain tunnel
persona: solo-developer
area: preview
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [cli, studio, agent]
---

## User value

As a developer working with an Agent or running a web app remotely, I want an explicit `@kb-labs/preview` plugin that Agents can invoke via MCP and I can manage from `Apps → Preview`, served over a separate registrable domain with RBAC and TTL, so previews stay convenient without auto-exposing arbitrary ports or leaking Studio cookies.

## Prerequisites

- [ ] `@kb-labs/preview` installed in a project and Gateway configured with a separate preview registrable domain (`*.kbpreview.<domain>`).

## Steps

| # | Action | Expected |
|---|---|---|
| S-424.1 | Expose a running dev server port using `@kb-labs/preview` via CLI or Agent MCP tool | The tunnel publishes a temporary URL on the isolated preview domain with an explicit TTL, and appears in Studio under `Apps → Preview`. |
| S-424.2 | Request the preview URL without valid project authorization or after TTL expiration | Gateway rejects the request with `401`/`403` (or `410` after TTL expiry); host-only `SameSite=Strict` Studio cookies (`kb_access`, `kb_refresh`, `kb_csrf`) and any `__Host-*` cookies are stripped and never forwarded to the preview domain. |
