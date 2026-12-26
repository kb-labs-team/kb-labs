---
id: S-397
title: Studio — internationalization, live language switching, and plugin localization contracts
persona: solo-developer
area: studio
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api, cli, agent]
---

## Goal

I can use KB Labs Studio in English or Russian (switching live without losing open work), see translated platform controls and actionable errors with safe English fallback, and keep CLIs, MCP schemas, wire protocols, and agent language behavior predictable across local, secured, multi-project, mobile, and native desktop environments.

## Prerequisites

- Local or secured Studio with at least one registered project.
- For plugin isolation and external MF steps: two registered projects pinning different versions of the same plugin with `kb.plugin-i18n/1` dictionaries, plus one legacy plugin without `i18n`.
- For Tauri checks: desktop shell with `StudioHostBridge.setLocale` and a simulated legacy bridge without `setLocale`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-397.1 | Open `Settings → Appearance`, inspect the language switcher (`system`, `English`, `Русский`), switch from `English` to `Русский`, reload, then export, reset, and re-import settings. | Language options display endonyms directly below `Theme` and update `<html lang="ru">`. The selection persists under `appearance.locale` across reload, export, and re-import; reset returns to `system`. |
| S-397.2 | Open a page with an active plugin form and attention subscription, enter unsaved text in an input, switch language `en → ru → en` in Studio without reloading. | URL, selected project, unsaved form input, open modals, scroll position, and live attention subscription remain intact (no page remount or MF restart), while Studio shell, Ant Design controls, UI Kit primitives, `Intl` formatters, and localized plugin page/panel text update immediately. |
| S-397.3 | Set saved language to `ru` (or browser locale `ru-RU` with `system`), sign out or clear auth, and trigger the login screen, initial bootstrap, and a Gateway-unreachable state before any project is selected. | Login, bootstrap loading, and Gateway-unreachable messages render in Russian before project selection and authentication complete. |
| S-397.4 | Trigger (a) a localized `KB_*` catalog error with all required `details`, (b) a `KB_*` error missing a required interpolation parameter (e.g. non-wire `runtimeTemplateParameters` such as `{binary}` or `{sourceName}`), and (c) a plugin dictionary that attempts to declare a `KB_*` error key (related: `S-203.5`). | Localized errors preserve `code`, `correlationId`, validated `ErrorEnvelope` fields, and safe copy-diagnostics with no raw stack. Missing parameters fall back independently per field (`message`/`hint`) to English with zero raw `{placeholder}` tokens. Plugin dictionaries cannot override `KB_*` error codes. |
| S-397.5 | With Studio set to `ru`, open a legacy plugin that declares no `i18n` manifest field and inspect browser console logs, page chrome, `UIStatusBadge`, `UITimestamp`, `UIFilterBar`, and `UIConfirmModal`. | Zero console warnings or exceptions are emitted and no "unsupported language" banner appears on the plugin page. Plugin-owned strings render silently in English while Studio chrome, Ant Design controls, and shared UI Kit primitives/formatters render in Russian. |
| S-397.6 | Load an external Module Federation plugin built against `@kb-labs/sdk/studio` (`useLocale`, `usePluginI18n`, `useFormatters`) contributing a page, a `PluginContextPanel`, and a `StudioAttentionModule` using `LocalizedText`; switch language `en → ru`, omit one key from `ru.json`, and test a fixture with malformed JSON or invalid ICU syntax. | Page, context panel, and attention label update live without re-subscribing to attention. Missing keys fall back per-key to English while translated keys stay Russian. Malformed JSON or invalid ICU degrades safely to English without crashing the shell or plugin page. |
| S-397.7 | Open Studio in `ru` and in a `+35%` pseudolocale at mobile (`390×844`) and tablet (`768×1024`) viewports (related: `S-395`), inspecting the 5-column bottom tab bar, pinned Apps, Search (`UICommandPalette`), `UIFilterBar` drawer, and action sheets. | Bottom tab bar renders explicit concise short labels with no clipped or unreachable actions, `document.documentElement.scrollWidth <= window.innerWidth`, and filters, search, and action sheets remain touch-operable without horizontal overflow. |
| S-397.8 | In secured mode with two projects pinning different versions of the same plugin, fetch `/api/v1/projects/{projectId}/rest/plugins/@scope/name/locales/ru.json` for both projects, as an unauthorized user/project, with an invalid locale token (`../../package.json`), and with a symlink escaping `dist/locales`. | Each authorized project receives only its pinned plugin version's dictionary; unauthorized requests return HTTP `401`/`403` with no cross-project cache leak; invalid locale tokens and symlink escapes return HTTP `400`/`404` without disclosing files outside `dist/locales`. |
| S-397.9 | Modify a plugin's `dist/locales/ru.json` content without rebuilding `remoteEntry.js` and refresh discovery/registry (or upgrade/rollback between two versions with different dictionary digests). | `StudioPluginEntryV2.i18n.revision` changes to match the new dictionary content digest and Studio serves the updated translations without requiring a JS bundle rebuild. |
| S-397.10 | In the Tauri desktop shell, switch Studio locale `en → ru` and verify native menus; attempt to invoke `setLocale` with an unsupported locale or raw menu text; simulate a legacy bridge without `setLocale`; open `launcher/index.html` before Studio loads. | Supported desktop menus switch to trusted Rust-owned Russian labels; unsupported values or arbitrary strings are rejected; Studio runs cleanly when `setLocale` is absent; the launcher falls back to system/saved locale. |
| S-397.11 | Set Studio `uiLocale` to `ru` while leaving `agentLanguage` at default `'auto'`, then send an English prompt in Agents chat. | Agent chat UI chrome (buttons, headings, controls) stays in Russian while the agent replies in English matching the prompt. |
| S-397.12 | With Studio switched to `ru`, execute `kb version --json`, `kb --help`, an MCP tool schema listing, and capture a REST error response and server log line for a typed failure. | All CLI human/`--json` output, MCP tool schemas/descriptions, REST wire `ErrorEnvelope.message`/`hint`, and server logs remain in English. |
| S-397.13 | Place a project-scoped override dictionary at `.kb/i18n/plugins/@scope/name/ru.json` (for both a plugin with bundled `dist/locales/ru.json` and a legacy plugin with no `i18n` manifest field), including an overridden manifest/UI key, a forbidden `KB_*` error override, and a symlink escaping `.kb/i18n/plugins`. | Override keys take precedence over bundled `dist/locales` while un-overridden keys fall back per-key to bundled `ru.json` → `en.json` → English; legacy plugins without `manifest.i18n` receive the override in `/studio/registry`, `/studio/i18n/ru.json`, and `/plugins/@scope/name/locales/ru.json`; `StudioPluginEntryV2.i18n.revision` changes when override bytes change; `KB_*` overrides are stripped; symlink escapes are ignored/rejected without disclosing files outside `.kb/i18n/plugins`. |
| S-397.14 | With Studio set to `ru`, inspect **Administration → Roles & permissions**, **MCP & Agents → Add server**, and **Settings → API tokens** | Russian plural forms render accurately (`1 право`, `2 права`, `5 прав` — never `24 прав` or `2 прав`); built-in permissions such as `marketplace:read` and `marketplace:trust` display humanized Russian labels; plugin entries never duplicate `@kb-labs/*` package names; MCP transport options render localized Russian labels instead of `Stdio (local)`. |
