---
id: S-353
title: Activity — Publish and follow work across clients
persona: solo-developer
area: platform-core
priority: P1
status: planned
release: true
modes: [local, secured]
surfaces: [cli, api, agent]
---

## User value

As a developer I want to follow work started by external agents even when Studio is absent.

## Prerequisites

Use two local projects A and B. Start with CLI only. Repeat the cross-client steps with project MCP selected. Use ten independent publishers with access to A.

These are release acceptance criteria for [Activity v1](../../architecture/activity-protocol.md).

## Steps

| # | Action | Expected |
|---|---|---|
| S-353.1 | In A use the CLI to start “Prepare release” and read it from a second CLI process. | One running activity has a stable ID, start time and source. No Studio, MCP, Workflow or marketplace plugin is required. |
| S-353.2 | Start ten children under that ID with distinct request keys. Submit one creation again after losing its response. | The tree contains ten distinct children and one root. The repeated request returns the original child ID. |
| S-353.3 | Through MCP read the tree, publish progress on a child owned by the caller, then create a new root. Read both changes through CLI and the project API. | All three clients agree on IDs, parentage, current work and version. The new root appears once. A changed payload under the same creation key is rejected. |
| S-353.4 | Finish six children, leave three running and one waiting. Read the tree and finish a previously running child. Send an older update for it. | The first result shows 6 completed, 3 running and 1 waiting. The late update reports a conflict. The completed child stays completed and the parent retains its own status. |
| S-353.5 | Switch to B. Look up A’s root directly, list activities and try attaching a new child to A’s root. | No A content or counts appear. The attachment fails with a structured error and creates no child in either project. |
| S-353.6 | Through MCP open a text request on the new root, answer via CLI and collect the reply as the external publisher. Attempt to collect it with an unrelated identity in secured mode. | The owner retrieves the answer by request ID without an inbound callback. The unrelated identity cannot retrieve it. Activity history and ordinary change feeds contain no answer text. |
