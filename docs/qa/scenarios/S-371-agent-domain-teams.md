---
id: S-371
title: Agents — Coordinate work across domain teams
persona: solo-developer
area: agents
priority: P2
status: planned
release: false
modes: [local]
surfaces: [studio, cli]
---

## User value

As a developer I can delegate a project task to domain teams, follow their
decisions and resume work after a quiet period without paying for idle agents.

## Prerequisites

- [ ] Use a project with an orchestrator and two configured domain teams.
- [ ] Give each team scoped knowledge, tools, a head and specialist leads; prepare a Studio and SDK task requiring both teams.

## Steps

| # | Action | Expected |
|---|---|---|
| S-371.1 | Start a task requiring changes in both domains. | The orchestrator delegates to domain heads, who assign work to specialist leads and temporary workers. The work view identifies each owner, task and parent. |
| S-371.2 | Have one lead request advice from the other, then hand off a deliverable. | The consultation and handoff identify sender, recipient and typed outcome. Ownership remains visible and the receiving team can accept or reject the handoff. |
| S-371.3 | Finish a team's work and leave it idle, then send another task to that team. | The lead sleeps without model calls while idle. The new task wakes it with its scoped state and a fresh run; prior work remains available. |
| S-371.4 | Delegate implementation and request independent review. | Temporary workers finish after their assignments. Independent reviewers use each domain’s curated guidance and QA criteria. Studio supplies keyboard and rendering evidence, SDK supplies contract checks, and integration waits for both reviews. |
| S-371.5 | Exhaust the parent budget during delegated work. | Usage is aggregated across descendants against the shared parent budget. Child work stops or reports exhaustion to its parent without increasing the available budget. |
| S-371.6 | Inspect Activity for the task as an authorized project reader. | Activity shows team and child status without prompts, private knowledge or reply bodies. |
