---
id: S-369
title: Agents — Control tool access and confirmations
persona: solo-developer
area: agents
priority: P1
status: planned
release: false
modes: [local]
surfaces: [cli, studio, api]
---

## User value

As a developer I can choose how much autonomy an agent has and understand when a tool needs my approval.

## Prerequisites

Select Agents with a deterministic test provider and harmless tools representing read, write and restricted operations. Configure a small model for uncertain risk classification.

## Steps

| # | Action | Expected |
|---|---|---|
| S-369.1 | Run the same allowed read and write under Ask, Auto and Full access. Write and validate a session plan under Ask, including when the project root is a symbolic link. | Ask permits reads and session-scoped plan writing and validation. Other writes require an explicit mode change. A linked root resolves to its actual project directory. Auto permits policy-approved operations and requests confirmation for potentially destructive ones. Full access still respects hard restrictions. |
| S-369.2 | Request a prohibited operation in each mode, including with a permissive classifier result. Attempt persistent memory writes under Ask and during planning. | Deterministic restrictions block execution in every mode. No side effect occurs. Persistent memory writes require write authority. |
| S-369.3 | Submit an operation whose risk is uncertain. Inspect classification and its usage, then decline confirmation. | A small model assesses uncertainty within the policy boundary. The decision and cost are visible. Uncertain operations never run silently. Declining prevents execution. |
| S-369.4 | Make classification unavailable or return an invalid result. Let a confirmation expire. | Uncertain operations fail closed or wait for explicit authorized confirmation. Expired or missing confirmation cannot execute a tool. |
