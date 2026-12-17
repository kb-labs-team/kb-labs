# ADR-0059: Agent domain teams

**Date:** 2026-12-15  
**Status:** Proposed  
**Deciders:** KB Labs Team  
**Tags:** agents, runtime, delegation

## Context

Complex project tasks span domains that need clear ownership, reusable
knowledge and independent review. [S-371](../qa/scenarios/S-371-agent-domain-teams.md)
records the future user outcome. The accepted
[Agents runtime profiles ADR](../../plugins/agents/docs/adr/0019-runtime-profiles.md)
groups runtime behavior through profiles while keeping the engine independent
of modes. Domain teams build on that boundary.

## Decision

The orchestrator assigns bounded work to domain heads. Each head owns its
domain and delegates to specialist leads. Leads direct temporary workers and
remain accountable for their deliverables. Heads and leads retain identity and
scoped state across runs. They sleep without model calls while idle and wake
on new work. A team defines ownership and knowledge, a reusable runtime profile
defines behavior, a session preserves conversation context and a run executes
work.

Allow horizontal consultation and handoff through typed messages identifying
sender, recipient, task, requested outcome and acceptance. Keep ownership
with the sender until the receiver accepts a handoff. Escalate unresolved
ownership or conflicting decisions to the orchestrator. Scope tools and
knowledge to the domain. Curate guidance and QA criteria for each team;
assign independent review to a different worker from the author.

For example, the Studio head asks the SDK head to review a proposed public
navigation contract. The SDK specialist returns a typed contract decision and
compatibility evidence. The Studio specialist supplies keyboard and rendering
checks. Each domain reviews its evidence independently before the orchestrator
accepts the integrated change.

All descendants draw from the same parent budget and respect inherited
execution limits. Track aggregate usage and stop or report exhaustion to the
parent. Publish bounded status and parent links to Activity without prompts,
private knowledge, tool inputs or reply bodies. Activity access follows project
permissions. Teams can operate without Workflow; workflow integration is
optional at the caller boundary.

For the first migration, allow an optional domain reference on existing
agent configuration. Existing profiles and sessions can continue without
a domain. Introduce durable team state and typed delegation before broader
migration.

## Consequences

Durable ownership requires persisted state, wake handling and bounded
handoff records. Independent review needs a separate execution identity.
The case is planned and does not gate the current release.

## Alternatives

A permanent model loop consumes resources while idle. A flat pool of
workers loses domain ownership and review responsibility. Coupling teams
to Workflow prevents direct CLI and Studio use.
