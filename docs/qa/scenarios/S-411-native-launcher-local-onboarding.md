---
id: S-411
title: Native launcher — macOS local Studio onboarding via kb-create
persona: solo-developer
area: studio
priority: P1
status: planned
release: false
modes: [local]
surfaces: [studio, cli]
---

## Goal

On macOS, when `Local Studio` (`http://localhost:3000`) is offline, the native launcher gives me a calm, non-technical way to start KB Labs locally using the canonical `kb-create` product presets—or copy the single installer command if `kb-create` is not installed yet—without altering iOS behavior or existing server-switching flows.

## Prerequisites

- macOS native Studio shell built from `studio/native/` (plus optional regular browser check without `window.__TAURI__.core.invoke`).
- `http://localhost:3000` is stopped so the `Local Studio` row probes `offline`.
- For `S-411.2`: `kb-create` binary installed at `$HOME/.local/bin/kb-create` or on `PATH`.
- For `S-411.3`: `kb-create` binary absent from `$HOME/.local/bin` and `PATH` (or launcher opened in a plain browser without the Tauri IPC bridge).

## Steps

| # | Action | Expected |
|---|---|---|
| S-411.1 | Launch the macOS native launcher while `Local Studio` (`http://localhost:3000`) is offline; then start Studio or simulate `online` and re-probe; also open the launcher on iOS and exercise `Add server`, `Check status`, and `Remove`. | On macOS when `Local Studio` probes `offline`, a calm **Start KB Labs locally** panel appears listing all 5 canonical presets (`ai-control-plane`, `custom-plugins`, `git-release`, `team-gateway`, `minimal`) matching `tools/kb-create/v2/scenario/presets.go`. It hides automatically once `Local Studio` probes `online`. On iOS it never appears, and existing server switcher, `Add server`, `Check status`, and `Remove` flows behave identically. |
| S-411.2 | With `kb-create` installed, select a preset and click **Start locally**; also test invalid/injected preset strings against the backend validator and simulate a failing `kb-create` run. | The backend validates `preset` against the strict 5-item allowlist (rejecting empty, unknown, path-traversal, and shell-metacharacter values) and spawns `kb-create install --preset <id> --no-open` directly with no shell interpolation inside `spawn_blocking`. The launcher shows a calm progress state, re-probes `http://localhost:3000`, and connects automatically once online (for non-CLI-only presets). If startup fails, the panel surfaces an actionable error including a concise stdout/stderr tail and the `<dataDir>/logs/kb-create.jsonl` log path hint. |
| S-411.3 | With `kb-create` missing (or in a regular browser without `window.__TAURI__.core.invoke`), open the launcher while `Local Studio` is offline, copy the install command, and click **Check again** after installing `kb-create`. | The launcher never throws; it displays a copyable, read-only `curl -fsSL https://kblabs.ru/install.sh | sh` command field (`spellcheck="false"`), a note explaining `KB_INSTALL_NO_LAUNCH=1` so users return cleanly to the app, and a **Check again** button that re-checks installer availability and re-probes `Local Studio`. |
| S-411.4 | Inspect `studio/native/src-tauri/capabilities/*.json` and `tauri.conf.json`, and attempt to navigate the native webview to a non-loopback HTTPS origin or a non-HTTP(S) scheme (`file://`, `javascript:`, `data:`). | `default.json` grants only local bundled launcher access (`local: true`, no `remote` URLs); `loopback.json` restricts remote capability access to `http://localhost:*/*` and `http://127.0.0.1:*/*`; no capability grants `https://*/*`, `core:default`, or `opener:default` (only `opener:allow-open-url` scoped to `http://*` and `https://*`). `tauri.conf.json` sets a restrictive `security.csp` without `'unsafe-inline'` or `'unsafe-eval'`, compatible with `launcher/index.html`. `on_navigation` blocks dangerous schemes, non-`localhost` `tauri://` hosts, and URLs with embedded credentials, while non-loopback HTTPS origins receive zero Tauri IPC access. |
