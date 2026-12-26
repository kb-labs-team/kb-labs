---
id: S-436
title: Evidence-first PR verification and repro-first bug triage with before/after previews
persona: team-member
area: agents
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [api, studio, cli, agent]
---

## User value

As a developer reviewing agent-authored changes and incoming bug reports, I want automated verification to catch weakened tests or ghost edits deterministically with typed finding codes, package a compact Evidence Bundle for fast approval decisions, and require customer bugs to produce a failing regression test plus a "before" `@kb-labs/preview` before proposing a fix with an "after" preview — cutting the 2026 review and verification tax.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Exercises deterministic diff/test verification fixtures, typed finding codes, Evidence Bundle artifacts, and repro-first gating locally. |
| `secured` | supported | Adds isolated `kb-node` execution, `@kb-labs/preview` before/after tunnels, and mobile PWA Activity decision cards. |

## Prerequisites

- **`local` & `secured`:** Registered project with deterministic fixtures for (a) weakened test assertion, (b) ghost edit (claimed edit with empty diff), (c) valid PR, (d) unreproducible bug report, and (e) reproducible bug report.
- **`secured`:** Configured `@kb-labs/preview` tunnel and inbound bug trigger (`Connection` or `Platform App`).

## Steps

| # | Action | Expected |
|---|---|---|
| S-436.1 | Trigger Evidence-First PR Verification on the weakened-assertion fixture. | Deterministic verification inspects protected test/case files and rejects/flags the PR with typed finding code `VERIFICATION_TEST_WEAKENED` instead of issuing an LGTM. |
| S-436.2 | Trigger Evidence-First PR Verification on the ghost-edit fixture (execution transcript claims edits while `git diff` is empty). | Deterministic verification rejects the PR with typed finding code `VERIFICATION_EMPTY_DIFF`. |
| S-436.3 | Trigger verification on the valid PR fixture and open its Activity decision card on Desktop (`1440×900`) and Mobile PWA (`390×844`). | Card surfaces `showInSummary` Evidence Bundle (case alignment, check results, diff summary, live `@kb-labs/preview` URL, and `metering-journal` cost) with at most one solid inverse primary CTA. |
| S-436.4 | Ingest the unreproducible bug report fixture into the Repro-First workflow. | Reproduction gate fails cleanly and exits with `0` speculative fix PRs opened; diagnostics appear in Activity. |
| S-436.5 | Ingest the reproducible bug report fixture into the Repro-First workflow and let it complete. | Workflow commits one regression test proven `FAIL` on base SHA plus a "before" `@kb-labs/preview` URL, applies the fix making that exact same test `PASS` on fixed SHA plus an "after" `@kb-labs/preview` URL, and links both previews and proof in PR and Activity. |

## References

- [ADR-0069](../../adr/0069-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0056](../../adr/0056-activity-and-interactions.md), [ADR-0058](../../adr/0058-agent-execution-policy.md)
- [S-424](./S-424-preview-plugin-and-isolated-domain-tunnel.md)
