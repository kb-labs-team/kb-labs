---
id: S-394
title: Interactive kb-create CLI wizard, interrupt resume, validation loops, and lifecycle confirmations
persona: solo-developer
area: install
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [cli]
---

## Goal

A solo developer running `kb-create` interactively in a real terminal can complete guided installation across every built-in scenario, recover from Ctrl-C interruptions with `--resume` without losing non-secret answers or leaking secrets, correct invalid inputs in place, select optional components and providers before confirming, and safely confirm or cancel `doctor --fix`, `rollback`, and `uninstall`.

## Prerequisites

- [ ] Built `kb-create` binary and a PTY harness (real pseudo-terminal with interactive stdin/stdout) using an isolated temporary `HOME`, `XDG_DATA_HOME`, and `--platform-root`.
- [ ] Local release index and offline/fixture artifacts so interactive flows can complete without external network flakiness.

## Steps

| # | Action | Expected |
|---|---|---|
| S-394.1 | Launch `kb-create install --platform-root <root>` inside a real PTY and walk through the interactive wizard for each built-in scenario: `commit`, `explore`, `release`, `plugin-author`, and `custom`. | The wizard presents clear prompts tailored to each scenario, applies the matching component/plugin defaults, displays a readable summary before applying changes, and completes with a verified active receipt and exit code `0`. |
| S-394.2 | Start an interactive `kb-create install` session, enter several non-secret answers and a secret value (or secret env reference), press `Ctrl-C` (`SIGINT`) mid-wizard, inspect the persisted answer file, then rerun `kb-create install --resume --platform-root <root>`. | Pressing `Ctrl-C` exits cleanly without leaving a corrupt lock or partial receipt and persists only non-secret answers (raw secret values are never written to disk or echoed in output). Rerunning with `--resume` restores the saved non-secret answers without re-prompting for them, re-requests or reads any required secret safely, and completes installation. |
| S-394.3 | During the interactive wizard, supply invalid values sequentially: (a) malformed Gateway URL, (b) already-occupied TCP port, (c) unknown component or invalid scenario ID, and (d) missing/empty required secret environment variable; then provide valid values on retry. | Each invalid entry triggers an inline validation message (`KB_INSTALL_WIZARD_INPUT_INVALID`, `KB_INSTALL_PORT_IN_USE`, `KB_INSTALL_SCENARIO_INVALID`, or `KB_INSTALL_SECRET_INPUT_INVALID` class) explaining what is wrong and re-prompts cleanly without crashing, losing earlier valid answers, or writing bad config. Valid retry input advances the wizard to completion. |
| S-394.4 | Choose `custom` (or toggle optional components) in the interactive wizard to select combinations of `studio`, `workflow`, and `mcp` plus available provider options, review the confirmation summary, decline once to edit a choice, then confirm to apply. | Only the selected optional components (`studio`, `workflow`, `mcp`) and chosen providers appear in the summary, the user can step back or cancel before apply with zero filesystem mutations, and confirming installs strictly the confirmed selection matching the final receipt. |
| S-394.5 | Exercise interactive lifecycle commands in a PTY on an installed platform root: (a) `kb-create doctor --fix --platform-root <root>` when a repairable issue exists, (b) `kb-create rollback --platform-root <root>` with an available snapshot, and (c) `kb-create uninstall --platform-root <root>` — testing both declining (`n`) and confirming (`y`) each destructive prompt. | Each command clearly displays the exact planned actions (and target snapshot or removal paths) before mutating state. Declining (`n`) exits cleanly with zero destructive changes and leaves the active receipt and running services intact. Confirming (`y`) executes the exact approved recovery, rollback, or uninstall plan and reports the verified outcome. |

## Dependencies

- [tools/kb-create/v2/README.md](../../../tools/kb-create/v2/README.md) documents built-in scenarios (`commit`, `custom`, `explore`, `plugin-author`, `release`), `--resume`, and lifecycle flows (`doctor --fix`, `rollback`, `uninstall`).
- [tools/kb-create/v2/cmd/kb-create-v2/command_flags.go](../../../tools/kb-create/v2/cmd/kb-create-v2/command_flags.go) defines `--scenario`, `--components`, `--resume`, `--snapshot`, and `--yes`.
- [tools/kb-create/v2/contracts/error.go](../../../tools/kb-create/v2/contracts/error.go) defines `KB_INSTALL_WIZARD_INPUT_INVALID`, `KB_INSTALL_SCENARIO_INVALID`, `KB_INSTALL_SECRET_INPUT_INVALID`, and `KB_INSTALL_PORT_IN_USE`.
