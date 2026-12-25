---
id: S-416
title: Agents — Propose plugin enable with Activity Center operator approval
persona: solo-developer
area: agents
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [agent, api, studio]
---

## User value

As a developer, I want an agent to be able to propose enabling an installed plugin without granting itself authority to modify my project, so I can inspect the plugin's real manifest permissions and Studio surfaces in the Activity Center and approve or reject the change with one click.

## Prerequisites

- [ ] A registered project with at least one installed/discoverable plugin that is currently disabled.
- [ ] Activity service is available for the project runtime and Host.
- [ ] For secured mode, a signed-in human browser session (or trusted local Studio operator in local mode) for approval, and a machine/PAT credential for agent proposal and self-approval denial checks.

## Steps

| # | Action | Expected |
|---|---|---|
| S-416.1 | Call `POST /api/v1/plugins/propose-enable` with `{ projectId, packageId }` (optionally attempting to include spoofed `permissions`, `capabilities`, or `summary` fields) | Host resolves the plugin's real manifest and package metadata from catalog discovery and/or marketplace inventory (never trusting agent-supplied permission text). Unknown packages return `404 KB_PLUGIN_NOT_FOUND`. For a valid plugin, Host opens an Activity record and a `kind: 'choice'` interaction (`choices: ['approve', 'reject']`, `operatorOnly: true`) summarizing plugin ID, version, declared permissions/capabilities, and Studio pages/menus. |
| S-416.2 | Open the Activity Center in Studio for the project and review the open `operatorOnly` approval interaction; submit `'approve'` as a verified human (or trusted local Studio operator) — and in a separate proposal submit `'reject'`; also replay a duplicate `'approve'` | On `'approve'`, Host enables the plugin via `marketplace.setEnabled({ scope: 'project', projectRoot, packageId }, true)`, acknowledges the interaction receipt with `delivered`, and marks the parent activity `completed`. Duplicate `'approve'` answers are idempotent and do not call `marketplace.setEnabled` a second time. On `'reject'`, Host leaves the plugin disabled, acknowledges the receipt with `rejected`, and marks the parent activity `cancelled`. |
| S-416.3 | As a machine credential or PAT caller (including the caller that initiated the proposal), attempt to answer the `operatorOnly: true` approval interaction directly via `activity.interaction.answer` or `handlePluginEnableInteractionAnswer` | The request fails closed with `403` (`FORBIDDEN` / `KB_AUTH_FORBIDDEN`). The interaction remains `open`, no receipt is accepted, and the plugin remains disabled. |
| S-416.4 | Invoke the built-in MCP tool `kb_plugin_propose_enable` and the built-in agent tool `plugin_propose_enable` with `{ packageId, reason? }` (including verifying extra spoofed fields are rejected/ignored) | Both tools target `POST /api/v1/plugins/propose-enable` on the configured Gateway/Host origin. The MCP tool forwards only caller authentication headers (`authorization`, `cookie`, `x-csrf-token`), never internal identity headers, and neither tool can enable a plugin without human operator approval. |

## References

- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)
- [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md)
- [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [S-182](./S-182-marketplace-install-activity.md), [S-374](./S-374-agent-project-settings.md), [S-413](./S-413-external-mcp-connect-and-cli-backends.md)
