---
id: S-372
title: Agents — Select reasoning effort from the CLI
persona: solo-developer
area: agents
priority: P2
status: planned
release: false
modes: [local]
surfaces: [cli]
---

## User value

As a developer running an agent from the CLI, I can select a supported reasoning effort and receive an actionable error before execution when it is unavailable.

## Steps

| # | Action | Expected |
|---|---|---|
| S-372.1 | Run `kb agent run --task "Inspect the project" --reasoning-effort high` with a provider advertising high effort for the selected tier. | The agent starts and the provider receives high effort through the common LLM contract. |
| S-372.2 | Repeat with a provider that does not advertise high effort, then use an invalid effort value. | Each invocation returns an actionable error before starting the agent or invoking the provider. Omitting the flag retains the provider default. |
