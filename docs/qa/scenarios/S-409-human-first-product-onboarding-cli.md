---
id: S-409
title: Human-first kb-create product onboarding, smart bare launch, presets, and install.sh handoff
persona: solo-developer
area: install
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [cli]
---

## Goal

A developer installing KB Labs for the first time can launch bare `kb-create`, pick a goal-oriented product preset in a styled interactive TUI with smart environment defaults, review a compact summary, auto-open Studio after setup, and manage an existing installation from a compact status menu — without losing deterministic CLI/CI contracts or privacy guarantees.

## Prerequisites

- [ ] Built `kb-create` binary on macOS or Linux and isolated temporary `HOME`, `XDG_DATA_HOME`, and `--platform-root`.
- [ ] Local sealed release index and fixture artifacts for interactive and PTY verification.

## Steps

| # | Action | Expected |
|---|---|---|
| S-409.1 | Launch bare `kb-create` in an interactive TTY with no active installation at the target platform root, choose the default `Full AI Control Plane` preset (arrow keys or digit), review the compact 5-line summary (`[Enter] Install & Launch · [c] Customize · [q] Cancel`), and confirm. | Launches the styled product setup TUI presenting 5 goal-oriented presets (`ai-control-plane`, `custom-plugins`, `git-release`, `team-gateway`, `minimal`), compiles `ai-control-plane` to `studio,mcp,workflow` plus the 6 official Marketplace plugins (`agents`, `mind`, `review`, `commit`, `release`, `workflow-studio`), applies the plan, writes non-secret `state/onboarding.json` (`preset`, `title`, `installedAt`, mode `0600`), prints the Studio URL & next steps, and opens Studio in the browser unless `--no-open` or `KB_NO_OPEN=1` is set. |
| S-409.2 | Launch bare `kb-create` in an interactive TTY against an already-installed platform root; also run bare `kb-create` with non-TTY stdin/piped output. | On an installed root in TTY, displays a compact status card (version, host state, Studio URL) and interactive action menu (`Open Studio`, `Start`/`Restart host`, `Check health (kb-create doctor)`, `Update platform`, `Change setup / install preset`, `Uninstall platform`, `Quit`). In a non-TTY pipe, prints standard CLI help and exits `0` without hanging. |
| S-409.3 | Run Product Setup (a) inside a Git repository vs. outside one, and (b) with `OPENAI_API_KEY` set in the environment vs. unset on an AI preset. | Inside a Git repo, offers a 1-line `Connect current repo (<name>)? [Y/n]` prompt explicitly noting zero `.kb/` files are written to the repo; outside a Git repo, skips the project prompt. With `OPENAI_API_KEY` set, prints confirmation and skips prompting; when unset, offers an optional hidden prompt explaining Enter skips it cleanly without blocking Studio or external MCP clients. Raw keys are never echoed or saved in `onboarding.json` or logs. |
| S-409.4 | Invoke `kb-create install --preset <id>` for `ai-control-plane`, `custom-plugins`, `git-release`, `team-gateway`, and `minimal`, and separately invoke legacy flag flows (`--scenario`, `--components`, `--index`, `--resume`, `--config`, `--input`, `--json`). | Each preset resolves deterministically to its declared components, access mode, and official Marketplace plugins. Explicit legacy flags continue to route through the classic scenario/machine flows without regressing `S-040`, `S-348`, or `S-394`. |
| S-409.5 | Send install telemetry with `DO_NOT_TRACK=1` and separately with `KB_TELEMETRY=0` while `--telemetry-consent` and `--telemetry-endpoint` are passed; also inspect a permitted event and a human install error message. | `DO_NOT_TRACK=1` and `KB_TELEMETRY=0`/`false` suppress telemetry completely. Permitted events include only non-sensitive fields plus optional `preset` and `entry`. Human failure output includes an actionable documentation link (`<docsBase>/errors/<CODE>`). |
| S-409.6 | Run `install.sh` (a) non-interactively / with `KB_INSTALL_NO_LAUNCH=1`, and (b) inspect the recommended next-step output. | Recommends bare `kb-create` (instead of `kb-create install`). When interactive with `/dev/tty` available and `KB_INSTALL_NO_LAUNCH` unset, prompts to launch `"$DEST"` directly without requiring `source ~/.zshrc`. |
| S-409.7 | Run `kb-create` operations that succeed and fail (both catalogued `*diag.Diag` errors containing sensitive cause text and unexpected errors) under isolated `HOME` and `XDG_DATA_HOME`. | Every non-trivial operation appends a redacted JSONL entry to `<dataDir>/logs/kb-create.jsonl` (mode `0600`, never creating `$HOME/.kb`) containing `timestamp`, `version`, `os`, `arch`, `operation`, `outcome`, `durationMs`, and on failure `correlationId`, `code`, `message`, `reason`, `hint`, redacted `cause`, `docsUrl`, and any `logPath`/`diagnosticPath`. Human-mode failures display an actionable next step plus `Docs: <docsBase>/errors/<CODE>`, `Log: <path>`, and `Diagnostic: <dossierPath>` when present. Machine `--json` mode preserves the strict catalog error envelope unmodified while still writing the redacted `kb-create.jsonl` record. |
| S-409.8 | Install the custom-plugins preset with the platform canary channel, then repeat with stable and with caller-supplied exact Marketplace specs. | Preset-owned official plugins resolve through the configured Marketplace source's canary channel for canary installs. Stable keeps the default channel and explicit specs remain unchanged. Registry signatures and source restrictions still apply. |

## Dependencies

- [tools/kb-create/v2/scenario/presets.go](../../../tools/kb-create/v2/scenario/presets.go) declares the 5 product presets and `onboarding.json` metadata.
- [tools/kb-create/v2/wizard/product_tui.go](../../../tools/kb-create/v2/wizard/product_tui.go) renders the styled interactive setup TUI and installed action menu.
- [tools/kb-create/v2/telemetry/telemetry.go](../../../tools/kb-create/v2/telemetry/telemetry.go) enforces opt-in consent and `DO_NOT_TRACK` / `KB_TELEMETRY` env opt-outs.
- [tools/kb-create/install.sh](../../../tools/kb-create/install.sh) provides the shell bootstrap and optional direct TUI launch.
