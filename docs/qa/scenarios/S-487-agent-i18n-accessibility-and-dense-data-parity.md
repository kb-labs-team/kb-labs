---
id: S-487
title: Agents — Locale parity (RU/EN), dense data stress and keyboard accessibility
persona: solo-developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio]
---

## User value

As a Russian- or English-speaking developer using keyboards, screen readers, browser zoom, or high-density repositories I can use every Agents screen comfortably with complete translations, zero layout breakage, and full accessibility compliance.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled.
- [ ] Seeded dataset with `50+` sessions (including a 100-character unspaced title), `20+` changed files, `100+` MCP tools/skills, and a markdown turn containing a 12-column table, deep nested lists, long unbroken URLs/hashes, and wide code blocks.

## Steps

| # | Action | Expected |
|---|---|---|
| S-487.1 | Switch Studio language between `ru` and `en` and inspect `Sessions Hub`, `OnboardingCard`, composer controls/tooltips, `AgentGateCard`, `Right Inspector` (`Changes`, `Plan`, `Runs`, `Context`), `WorkflowDraftCard`, `LogSummaryCard`, `AdapterSetupCard`, `PluginActivationCard`, `SurfaceFallbackCard`, Agent settings, and error banners. | Zero untranslated keys, zero raw i18n key strings, zero mixed RU+EN fragments inside a single control or sentence, and correct Russian pluralization (`1 файл / 2 файла / 5 файлов`, `1 минута / 2 минуты / 5 минут`). |
| S-487.2 | View the extreme-string and markdown stress turn at Desktop (`1440×900`) and Mobile (`390×844`), including 20+ changed files in `Right Inspector`. | Zero horizontal page overflow (`scrollWidth <= clientWidth`). Long titles truncate cleanly with tooltip. Wide tables and code blocks scroll internally inside their own containers without pushing the composer or `840px` rail off-screen. |
| S-487.3 | Scroll and filter across `50+` sessions in `Sessions Hub`, `20+` files in `Right Inspector` → `Changes`, and `100+` tools/skills in Agent settings. | Lists stay responsive without frozen frames, sticky headers/footers remain reachable, scrolling/pagination works smoothly, and numeric counters use `tabular-nums`. |
| S-487.4 | Navigate exclusively with `Tab`, `Shift+Tab`, `Enter`, `Space`, and `Escape` through `Sessions Hub`, mobile sidebar drawer, `UIConfirmModal`, `Right Inspector` drawer/sheet, and popovers. | Modals and drawers trap focus while open and return focus to their exact trigger button on close. Every interactive control displays a visible focus ring in both Light and Dark themes (`ADR-0062` / WCAG AA). No keyboard traps exist. |
| S-487.5 | Inspect DOM roles, accessible names, and live regions for streaming assistant turns, pending `AgentGateCard` approvals, unread session rows, icon-only buttons (`⋮`, `Stop`, `Retry`, `Close inspector`), and error banners. | Every icon-only button has a localized `aria-label`. Unread rows carry `sr-only` text instead of visual truncation clutter. Streaming status, approval, and error transitions announce via `aria-live="polite"` or `role="alert"`. Decorative icons carry `aria-hidden="true"`. |
| S-487.6 | Set browser zoom to `200%` on Desktop (`1440×900`) and inspect both Light and Dark themes across empty state, active streaming, `AgentGateCard`, and `Right Inspector`. | Zero clipped primary controls, zero overlapping popovers or sticky bars, readable context ring and secondary metadata in both themes, and composer remains usable without horizontal page scroll. |

## References

- [ADR-0062](../../adr/0062-studio-and-plugin-internationalization.md)
- [ADR-0073](../../adr/0073-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-484](./S-484-agent-studio-redesign-and-craft.md)
