---
id: S-440
title: Async webhook ingress, durable delivery, and autonomous GitHub CI recovery
persona: team-member
area: workflow
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [api, studio, cli, agent]
---

## User value

As a team member moving KB Labs to the cloud, I want a signed GitHub CI failure webhook to be durably accepted even when the project runtime is cold or nodes are offline, wake the project lazily, run an isolated repair workflow (with nested QA and explicit shell containment) under its `AutomationGrant`, push without overwriting concurrent commits, wait for green CI without polling, and post an Evidence Bundle to Activity — without runaway retry loops.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Exercises local durable inbox, subscription admission, `ExecutionAuthority`, `builtin:shell` grant check, and `builtin:wait-event` with a local operator and simulated GitHub deliveries. |
| `secured` | supported | Requires verified `browser-operator` setup; enforces HMAC verification, `repository.id` binding, `/webhooks/` edge proxy, Control-Plane Vault push, `AutomationGrant`, and `kb-node` isolation. |

## Prerequisites

- **`local`:** Registered project with trusted `repair-ci` workflow (including nested QA child workflow), local `Connection`, `Subscription`, `AutomationGrant`, and local loopback operator.
- **`secured`:** Same project plus verified `browser-operator` session, `/webhooks/` nginx edge route, Control-Plane Vault push credentials, assigned `kb-node` (`kb-sandbox-runner`), and HMAC `Connection` bound to `repository.id`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-440.1 | Send four requests to `POST /webhooks/v1/{connectionId}` (no `x-kb-namespace` header) while project runtime is cold and `0` `kb-node` workers are online: (a) invalid HMAC signature, (b) valid signature for an unbound `repository.id`, (c) replayed signed payload with a spoofed `X-GitHub-Delivery` header (when body-hash/replay protection is enabled), and (d) valid `workflow_run.completed` (`conclusion: "failure"`). Restart Gateway immediately after `(d)`. | `(a)` returns HTTP `401` during raw-byte `preParsing` authentication before Fastify JSON parsing or touching the Durable Inbox (including when an unauthenticated payload contains malformed JSON or omits a configured signature prefix such as `sha256=`), and unknown/disabled connections (`404`) or per-connection `maxBodyBytes` overflows (`413`) are rejected before buffering past the connection limit or invoking `JSON.parse`. `(b)` returns HTTP `403` and creates zero runs. `(c)` is rejected as replay without creating a run. `(d)` persists atomically to the Durable Inbox, returns HTTP `202 Accepted`, and survives the Gateway restart. |
| S-440.2 | Simulate a pre-persist database failure on a valid delivery, retry with the same `X-GitHub-Delivery`, then replay the same `X-GitHub-Delivery` again after durable admission. Separately rotate the `Connection` secret (`current` + `previous` grace window) and test `current`, active `previous`, and expired `previous`. | Pre-persist failure never burns the delivery key, so the retry admits cleanly. The post-admission duplicate returns duplicate status without spawning a second run. `current` and unexpired `previous` succeed; expired `previous` returns HTTP `401`. |
| S-440.3 | Allow the project runtime to wake lazily and bring an assigned `kb-node` online while the failing PR branch also carries a modified workflow YAML. | A single logical run is admitted under `AutomationGrant`. The node checks out the failing `head_sha` while loading the workflow definition exclusively from trusted `master`. The nested child QA workflow inherits `ExecutionAuthority` and executes plugin steps with zero `KB_AUTH_FORBIDDEN` errors. |
| S-440.4 | Run an autonomous workflow containing `builtin:shell` first without an explicit shell grant, then with `shell: { allow: ['pnpm test'], runtime: 'sandbox' }` against a PR fixture whose `package.json` attempts to read Vault env vars and write outside `/workspace`. | Without explicit shell grant, step fails closed with `KB_AUTH_FORBIDDEN`. With sandbox shell grant, the untrusted PR script cannot read Control-Plane Vault credentials or mutate host/plugin binaries. |
| S-440.5 | Publish the repair commit via Control-Plane Vault without `--force`: (a) simulate node disconnect immediately after external push and trigger retry recovery; (b) advance the remote branch to a different commit before push runs. | Push credentials are never written to `kb-node` disk. In `(a)`, retry detects the already-published SHA and succeeds without a duplicate push. In `(b)`, expected-head mismatch fails with a conflict error without overwriting the concurrent commit. |
| S-440.6 | Suspend the run at `builtin:wait-event` for the correlated green `github.workflow_run.completed` (also test pre-arrival event delivered right before wait registration), confirm `kb-node` release, restart the workflow daemon, and deliver the event. | Both pre-arrival and post-restart events resume the run cleanly without polling, releasing the worker while waiting, and publish `showInSummary` Evidence Bundle artifacts (failure summary, diff, QA result, and `metering-journal` cost) to Activity. |
| S-440.7 | Under a controlled clock, trigger recursive CI-failure events caused by bot-authored commits beyond the subscription's `cooldownMs` and `maxRunsPerWindow`. | Loop stops deterministically at the configured limit; suppressed deliveries and the stop reason appear in Delivery history and Activity with zero additional runs admitted in the window. |

## References

- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md), [ADR-0064](../../adr/0064-distributed-execution-plane-and-project-nodes.md)
- [S-393](./S-393-ci-headless-tokens-and-webhook-workflows.md), [S-422](./S-422-mobile-workflow-cron-and-offline-control-plane.md), [S-447](./S-447-durable-delivery-recovery-dead-letter-and-replay.md)
