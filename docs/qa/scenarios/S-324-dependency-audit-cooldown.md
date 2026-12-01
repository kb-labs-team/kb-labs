---
id: S-324
title: Workspace dependency audit tracks temporary release-age exceptions
persona: platform-developer
area: platform-core
priority: P1
status: active
release: false
modes: [local]
surfaces: [cli]
---

## Goal

As a workspace maintainer, I can keep routine changes moving while an existing vulnerability waits for its patch to age and see when temporary pnpm exceptions are due for removal.

## Steps

| # | Action | Expected |
|---|---|---|
| S-324.1 | Run `scripts/local-gate.sh batch` with an approved deferral for an existing moderate or high advisory and a published fix still inside the workspace release-age window | The audit stage prints the advisory, exact fixed version and eligibility time. The stage succeeds only if every relevant finding qualifies. At eligibility time, a remaining finding fails the stage again. |
| S-324.2 | Run the same audit stage after introducing a new vulnerable version or dependency path, or when audit data is unavailable | The stage fails with a diagnostic. The deferral applies only to exposure already present on the base ref. |
| S-324.3 | Run the daily Security scan with an expired release-age exclusion or a tracked temporary override whose replacement has aged | The expiry step fails with the exact config entry and eligible version to review. The dependency audit still runs with its ordinary `moderate` threshold. |

## Evidence

Run `node --test scripts/ci/dependency-cooldown.test.mjs` for advisory, baseline and expiry checks. Run `python3 scripts/local-gate.test.py` to verify the batch gate reports audit failures.
