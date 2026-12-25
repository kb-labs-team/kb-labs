---
id: S-423
title: Persistent agent sessions, managed background processes, and independent commit execution
persona: solo-developer
area: agents
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio, cli, api]
---

## User value

As a developer using Agents and Commit across sessions, I want interactive environments to preserve agent-installed tooling and managed background processes across pauses, and I want `@kb-labs/commit` to run independently against the project's `ctx.cwd` with remote push credentials held exclusively in the Control Plane, so plugins stay decoupled from infrastructure.

## Prerequisites

- [ ] A project with `@kb-labs/agents` and `@kb-labs/commit` installed and an assigned execution node supporting persistent command runtimes.

## Steps

| # | Action | Expected |
|---|---|---|
| S-423.1 | Start an agent session that installs a system tool or launches a managed background process (for example a training job), then leave the browser and reconnect | The background process holds a sleep-prevention lease until exit or TTL; reconnecting restores the session from Control-Plane DB and displays confirmed turn output and process status without "Space" jargon. |
| S-423.2 | Open the independent Commit plugin page after agent edits and apply + push a commit | `@kb-labs/commit` executes in its own immutable OS cell over the project's `ctx.cwd`, while `git.push` / Draft PR credentials stay exclusively inside the Control Plane vault and are never written to `kb-node` disk. |
| S-423.3 | Pause a run on an approval longer than 24 hours and approve after initiator token expiry | Resumption revalidates live initiator/IdP claims or records an explicit audited continuation authorization by the approving operator; revoked principals are never silently extended. |
