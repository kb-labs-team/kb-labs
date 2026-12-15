---
id: S-359
title: Activity — Publish and observe work from a plugin through the SDK
persona: plugin-author
area: platform-core
priority: P1
status: planned
release: true
modes: [local, secured]
surfaces: [cli, studio, api]
---

## User value

As a plugin author I can use Activity from a handler with the project's
identity and permissions, without configuring a Gateway client or token.

## Prerequisites

Use two registered projects A and B. Install a fixture plugin built against the
public SDK. Give it permission to publish, update and read its work in A.
Select Studio for the browser step and Workflow for the workflow step.

## Steps

| # | Action | Expected |
|---|---|---|
| S-359.1 | In A run the fixture command without providing an endpoint, token or project ID to the plugin. Create work through useActivity(), update progress and read it through ctx.platform.activity. From a separate CLI process read the returned ID. | Both reads show the same ID, plugin source, running state and progress. Calling the hook alone creates no record. |
| S-359.2 | Open Activity in Studio for A. Have the fixture create a child and finish the work. Refresh History and expand the parent. | The original root and child each appear once with their final results. The browser reads the real project service. |
| S-359.3 | In B try to read A's ID and attach a child to it. Try a write from a plugin without publication permission in A. | The operations fail without exposing A's record to B. The denied plugin cannot publish by supplying another source or project. |
| S-359.4 | Run the publishing command as a workflow step and then invoke a command that only reads Activity. | The published record links to the step through the host's parent activity. Reading creates no extra work. |
| S-359.5 | From the fixture open a text request. Answer through CLI and collect the reply through the plugin's hook. | The owner can retrieve and acknowledge the answer without blocking a worker throughout the wait. Ordinary history contains no answer text. |
| S-359.6 | In A publish work from two sources. Use a plugin whose manifest grants only reading its own work. Inspect by ID, snapshot, children and changes. Try publishing. Repeat without any Activity grant. | Only the plugin's own work is visible, including counts and related events. The write fails. Without a grant both reads and writes fail. |
| S-359.7 | In A grant reading one additional source through the standard manifest. Inspect that source and a third source. Then explicitly grant all sources in A, try updating another publisher's work and try reading B. | Only granted sources are visible within host policy. Even the wildcard grants no write access and never crosses projects. |
