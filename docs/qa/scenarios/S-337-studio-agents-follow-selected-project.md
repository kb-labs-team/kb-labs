---
id: S-337
title: Studio — Keep Agents sessions within the selected project
persona: solo-developer
area: agents
priority: P1
status: planned
release: true
modes: [local, secured]
surfaces: [studio]
---

## User value

As a developer using Agents in Studio, I can switch between registered projects
without seeing another project's sessions or live conversation, because every
plugin request follows the project selected in Studio.

## Prerequisites

- [ ] Two registered projects, A and B, both have the Agents plugin enabled and the `orchestrator` agent available.
- [ ] Each project has a distinct Agents session; project A can produce a live update while its session is open.
- [ ] In secured mode, the user is signed in and can access both projects.

## Steps

| # | Action | Expected |
|---|---|---|
| S-337.1 | In Studio, select project A, open `/p/agent?session=<A-session-id>`, and wait for the live connection. | Studio receives `connection:ready` and `conversation:snapshot` for the A session. The browser's WebSocket request uses `/api/v1/projects/<A-project-id>/rest/ws/plugins/agents/session/<A-session-id>`; Studio supplies the selected project context, while the plugin continues to use its project-agnostic SDK API. |
| S-337.2 | While the A session is open, switch the project selector to B and open `/p/agent?session=<B-session-id>`. | Studio closes the A WebSocket, clears A's page state, and receives a B snapshot at `/api/v1/projects/<B-project-id>/rest/ws/plugins/agents/session/<B-session-id>`. No A transcript, session metadata, or new A events appear while B is selected. |
| S-337.3 | Switch back to project A and open its session again. | Studio closes the B connection and receives an A snapshot through A's project route. A session history is available only in A. |
| S-337.4 | In secured mode, attempt the project WebSocket upgrade without a valid session, then with a valid session cookie and an untrusted `Origin`. | The Gateway rejects the first handshake with HTTP 401 and the second with HTTP 403 before resolving or starting a project runtime; neither request receives a `101 Switching Protocols` response. A same-origin authenticated upgrade succeeds. |
| S-337.5 | In project A, start a new Agents task without selecting a specialized agent. | Studio requests the registered `orchestrator` agent, and the task/session is created in project A. |
| S-337.6 | Keep A's session open, start a message or approval action, then switch the shared Studio selector to B while the request or live event is pending | A's connection closes and its page state clears. The submitted action remains bound to A; late A events cannot change B's view. B displays only its own session state. |

## Dependencies

- S-141 covers the Agents project REST session lifecycle.
- S-199 covers installed plugins and MCP catalogs across projects.
