---
id: S-422
title: Mobile workflow and cron triggers with offline-tolerant Control Plane
persona: solo-developer
area: workflow
priority: P1
status: active
release: false
modes: [secured]
surfaces: [studio, api]
---

## User value

As a developer away from my laptop, I want to trigger workflows, view history, and inspect cron jobs from Studio PWA on my phone even when all project execution nodes are temporarily offline, so Control-Plane operations never stall and queued work executes once a node reconnects.

## Prerequisites

- [ ] A secured Control Plane with a project registered, durable task queue enabled, and Studio PWA accessible from a mobile viewport.

## Steps

| # | Action | Expected |
|---|---|---|
| S-422.1 | With `0` project nodes online, open Studio PWA on mobile and browse project metadata, workflow history, and approval status (`workspace: 'none'` routes) | Routes serve successfully from Control-Plane isolated workers without returning node-offline errors. |
| S-422.2 | Trigger a workflow run requiring project workspace access while `0` nodes are online, then bring an assigned node online | The run persists in the durable queue with status `queued`; once an assigned node connects, it claims the lease and completes the run without duplicate execution. |
