---
id: S-368
title: Agents — Choose model effort and approve a plan
persona: solo-developer
area: agents
priority: P1
status: active
release: false
modes: [local]
surfaces: [cli, studio, api]
---

## User value

As a developer I can control the cost and depth of an agent run and review a plan before execution.

## Prerequisites

Select Agents and a deterministic test provider with multiple model tiers and reasoning settings. Prepare a simple task and a task requiring escalation.

## Steps

| # | Action | Expected |
|---|---|---|
| S-368.1 | Select small, medium and large tiers and supported reasoning settings in a chat. Change settings between turns and reopen the chat. Repeat with an independently implemented adapter whose models advertise different reasoning levels. | Selections are saved per chat and the effective model and effort are available per turn through Response details. Each resolved model supplies its supported effort levels through the common adapter contract. Reasoning options reflect the configured adapter and selected model tier. Unsupported settings produce an actionable error before execution. If a tier cannot report capabilities, only its default is available while other tiers remain usable. |
| S-368.2 | Run the simple task with automatic routing, then trigger a documented escalation condition on the complex task. Delegate a task with explicit model instructions. | Response details exposes the initial tier and each escalation with a reason. Delegation follows its instructions within policy. The run stays within configured limits and records usage for each attempt. |
| S-368.3 | Start Plan Mode and inspect the generated plan. Decline approval, then approve a revised plan. | Planning permits only its allowed operations. No execution starts before approval of the current plan. The review displays the plan and any saved detailed specification, and the approved revision is the one executed. |
| S-368.4 | Attempt execution with a missing or stale approval. | Execution is blocked with an actionable explanation and no workspace changes. |
| S-368.5 | Implement an adapter that advertises different reasoning levels for two models through the SDK. Request each model through a tier for completion, streaming and tool calling. Repeat with a legacy adapter that omits reasoning support. | The selected model is probed and the requested effort reaches each supported call. Unsupported effort is reported before generation. The legacy adapter continues using its provider default when effort is omitted. |
| S-368.6 | Configure a small model without tool calling and a standard model with it. Ask the same question through CLI and Studio Auto, varying the first word, language and length. Repeat with a small maximum and with an explicit tier above that maximum. | Both surfaces default to the standard medium tier. Auto respects a lower maximum. A prompt cannot select a different provider or tier. Explicit choices are preserved or rejected before execution when outside the ceiling. Response details state why the initial tier was selected. |
