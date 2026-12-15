---
id: S-358
title: Activity — Control and follow work across clients
persona: solo-developer
area: platform-core
priority: P1
status: planned
release: true
modes: [local, secured]
surfaces: [cli, api, agent, studio]
---

## User value

As a project member I want to intervene and follow important changes without receiving every progress update.

## Prerequisites

Use Studio, MCP and a test owner that advertises supported actions, records invocations and can request input. Use a configured notification test sink.

## Steps

| # | Action | Expected |
|---|---|---|
| S-358.1 | Pause in Studio, resume through CLI and cancel through MCP, waiting for the owner to acknowledge each operation. | Each client shows only supported actions for the current state. Accepted commands stay pending until the owner reports the actual outcome. Direct submission of an unsupported command has no effect. |
| S-358.2 | Retry a failed operation twice using the same request key. | Exactly one linked attempt starts. The original failure and its history remain visible. |
| S-358.3 | Answer a choice, a form with a required field and an acknowledgement from the inbox. First submit the form incomplete. | Only permitted choices are selectable. Missing required input leaves the form open with a field error. Each valid response produces one receipt. |
| S-358.4 | Subscribe to a running activity in Studio and repeat through CLI under the same identity. Publish a progress tick and a request for input. | One subscription is visible through MCP. Progress creates no notification. The request creates one notification with a link to the request. |
| S-358.5 | Unsubscribe via MCP before the owner reports completion. | The subscription disappears in Studio. The completion remains in history without a subscription notification. |
| S-358.6 | In secured mode revoke access to a subscribed activity before the next change. Attempt a human-only approval with a machine credential. | No further subscription content is delivered. The machine response is denied and the request stays open. If human identity cannot be verified, approval stays blocked. |
