---
id: S-349
title: Local install — diagnose a broken setup
persona: solo-developer
area: platform-core
priority: P0
status: planned
release: true
modes: [local]
surfaces: [cli]
---

## Goal

A local developer can identify a broken platform installation and find the
next action without exposing a configured secret or a stack trace, or losing
project files.

## Prerequisites

- [ ] An installed local platform and a separate registered project containing a known file.
- [ ] The active installation receipt can be temporarily moved aside and restored.

## Steps

| # | Action | Expected |
|---|---|---|
| S-349.1 | Run `kb-create doctor --platform-root "$PLATFORM_ROOT" --json` on the healthy running platform | The JSON result reports an installed, running, reachable platform with `platform.ok: true`; the registered project's known file is intact. |
| S-349.2 | Move the active version's `.kb/v2/receipt.json` aside and run `kb-create doctor --platform-root "$PLATFORM_ROOT"` once in human mode and once with `--json` | Both invocations exit non-zero with `KB_INSTALL_RECEIPT_UNAVAILABLE`, the same actionable install hint, and their own non-empty correlation ID in the human or JSON diagnostic respectively. The two IDs are distinct. Neither output contains a configured secret value or a stack trace. The registered project's known file remains unchanged. |
| S-349.3 | Restore the receipt and rerun the doctor command | The healthy result returns and the registered project's known file remains unchanged. |

## Related cases

[PC-003](PC-003-health-diagnostics.md) describes the existing diagnostics
contract; [S-270](S-270-platform-plugin-workflow-logs.md) covers investigating
runtime failures through logs. More extensive repair scenarios remain in
[S-025](S-025-diagnose-broken-setup.md) outside the Release 1 gate.

## Coverage note

The journey configures a secret sentinel for this step and checks both output
forms for the value and stack traces, alongside the typed error and project-file
preservation. The claim still needs an installed candidate run to establish
release evidence.
