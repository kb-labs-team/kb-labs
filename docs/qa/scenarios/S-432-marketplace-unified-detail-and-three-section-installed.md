---
id: S-432
title: Marketplace — unified PackageDetailPage, three-section Installed, clean Discover, and PR #1097 integration
persona: solo-developer
area: marketplace
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## Goal

Give operators a calm, Linear/Vercel-grade Marketplace across desktop, tablet, and mobile with distinct `Store` navigation, three honest `Installed` sections (`Project plugins`, `Platform plugins`, `Platform adapters`), noise-free `Discover` cards, one consolidated `PackageDetailPage` supporting scoped URLs, clean integration with PR #1097's `/admin/platform/adapters` and `resolvePluginSettingsTarget`, and honest coverage of all 16 UI states.

## Prerequisites

- [ ] Running Studio with `marketplace:read` + `plugins:write` + `platform-settings:write` (or `local-admin`).
- [ ] At least one project-scoped plugin, one platform-scoped plugin (optionally sharing an ID with a project override), and one bound platform adapter (with optional `staged` config pending restart).
- [ ] Gateway discovery includes dev-only `@kb-labs/viewer` alongside official product plugins so catalog exclusion can be verified.

## Steps

| # | Action | Expected |
|---|---|---|
| S-432.1 | Open Marketplace across `1440×900`, `1024×768`, `768×1024`, and `390×844` in Light and Dark themes and EN/RU locales, inspect the primary rail, `<main>` landmark count, default view, per-project `Recent`, and Mobile `Menu` | Primary rail renders the `Store` icon (distinct from `Apps` `Blocks`), the DOM contains exactly one `<main>` landmark, `Installed` opens by default with `Discover` and per-project `Recent` (`S-362.7`), Mobile `Menu` shows an accurate active indicator and touch targets `≥ 44px`, and zero horizontal page overflow occurs at any viewport. |
| S-432.2 | Inspect **Marketplace → Installed** while loading and after load with project plugins, platform plugins, and platform adapters (including one plugin ID pinned in both project and platform locks) | Loading renders `<UISkeleton>` (no bare `Loading…` text). Loaded view renders three distinct sections: `Project plugins`, `Platform plugins`, and `Platform adapters` (with normalized names like `OpenAI LLM`, `SQLite Analytics`, active slot badges, and compact digest with full tooltip per `S-406.5`). Overlapping plugin IDs show project precedence, and removing the project pin warns before confirmation that the platform version will become active again. |
| S-432.3 | Open **Discover** and inspect cards, source labels, icons, click targets, platform compatibility, and statuses across official, installed, outdated, disabled, pending-restart, incompatible, and unavailable items | Entire card surface is a native stretched link (`cursor: pointer`, no redundant `Manage` button on installed cards without Studio UI; subtle hover `→` cue instead). Cards remove repeated `Plugin v2.121.0 Gateway` noise, double borders, and default raw `@scope/slug` lines; display quiet surface labels (`Studio · CLI · REST`); sources display honestly (`Available on this installation` vs named Registry sources); dev-only packages (`@kb-labs/viewer`) are excluded from the official catalog projection; icons follow the 3-tier hierarchy (custom static asset → Lucide → deterministic monogram, mapping legacy AntD icon names); cards accurately show `Install`, semantic status dots (`Installed · Project / Open`, `Platform-managed`, `Disabled`), `Update available` (keeping `Open` clickable), `Review required`, `Pending restart`, and `Status unavailable`. Compatibility warnings are silent when compatible or undeclared; when incompatible with the current platform version, a calm amber warning (`Requires platform {range}` / `Incompatible with platform`) appears and disables `Install`/`Update` with an explanation tooltip while keeping the card clickable to inspect details. |
| S-432.4 | Navigate to the same package via `/marketplace/package/@kb-labs/agents`, `/marketplace/package/%40kb-labs%2Fagents`, `/marketplace/%40kb-labs%2Fagents`, `/marketplace/installed/plugin/%40kb-labs%2Fagents`, and `/marketplace/registry/:handle/:name`, then switch tabs including a package without `CHANGELOG.md` | Every route resolves to the unified `PackageDetailPage` composition (never `Package not found` or `Plugin Not Found`) with persistent right inspector on desktop (no mid-word wrapping, stacked cleanly on tablet/mobile), 1-click CLI install command, `Share` (`S-410.1`), `AI Assistant` (`S-182.14`), and zero HTTP `404` requests when `CHANGELOG.md` is absent (tab hidden or honest empty flag). |
| S-432.5 | Open an installed bound/staged platform adapter detail (`AdapterContents`) and attempt removal as (a) `platform-settings:read`+`write` admin and (b) `project-admin` without `platform-settings:read`; also click **Settings** on plugins with custom (`studio.settings.pageId`) and schema-only settings | Adapter detail displays `active` vs `staged` bindings and pending-restart state. Admins see `Manage slots →` linking to `/admin/platform/adapters` (hidden without `platform-settings:read`), and removal of bound/staged adapters is blocked with `Open Adapter Slots →` (never `Unbind & Remove`). Plugin Settings actions always resolve through `resolvePluginSettingsTarget` (e.g. `/p/agent?view=settings` vs `/marketplace/settings?pluginId=...`). |
| S-432.6 | Open the header `Install…` modal (and legacy `/plugins` entry) and exercise empty installed, empty search, unconfigured Registry (`configured: false`), Registry missing trusted key, corrupt config, offline/stale, in-flight double-submit prevention, and Activity tracking | Header `Install…` uses calm secondary styling (leaving primary emphasis for catalog `Install`/`Update` actions) and handles `pkg@ver`, local path, and `.tgz` with server preview prior to confirmation (keeping `/plugins` compatible until revised). All 16 states render honestly: `Reset filters` appears only when search or a filter is active (with quiet result count on `Discover`), whole-row clickability works in `Installed` (controls elevated above link layer), unconfigured Registry stays calm without HTTP `400`, missing key explains why install is blocked, corrupt config never retry-loops, offline data shows stale indicator (never false `Up to date`), and duplicate submit is blocked with Activity outcome tracking. |
| S-432.7 | Switch Discover kind filters (`All` → `Plugins` → `Adapters` → `MCP servers` → `Plugins`) both slowly and rapidly when the configured Registry returns catalog summaries that omit `identity` (providing scoped `name` such as `@kb-labs/agents` and `fullName`) | Canonical `identity` is derived for every Registry summary, every card receives a unique React key, zero adapter or stale cards leak onto `Plugins`, zero duplicate DOM nodes accumulate across switches, installed status matches by derived identity, display names avoid raw scoped IDs, and clicking **Install** opens review for the clicked package rather than the first catalog entry. |

## Pass criteria

Marketplace feels calm and cohesive across viewports and themes, cleanly separates all three Installed categories, unifies scoped detail routes and legacy deep-links, integrates safely with PR #1097's staged adapter editor and plugin settings resolver, and handles every loading/empty/error/partial/offline state honestly.
