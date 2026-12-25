# KB Labs Studio — Design System & Multi-Viewport Contract

This is the normative, maintainable design-system contract for **KB Labs Studio** (shell, platform services, and first-party plugins). It defines **exact rules, tokens, theme mappings, and UI Kit ownership** so every screen feels calm, precise, and expensive — like **Linear**, **Vercel**, and **Raycast** — by construction rather than by manual per-page polish.

> **Relationship to sibling docs:** Read this file for the system contract (tokens, elevation, viewport rules, hard bans). Use [visual.md](visual.md) for current token values, [responsive.md](responsive.md) for touch/WebKit mechanics, [screens.md](screens.md) for task-specific compositions, and [kb-labs-product-ux-review](../../kb-labs-product-ux-review/SKILL.md) to audit rendered output.

---

## 1. North Star: What Makes a Product Feel "Expensive"

Premium developer tools feel expensive through **restraint and structural consistency**, not decoration:

- **Pure neutral canvas, crisp surfaces:** replace muddy cool-blue-grey (`#F4F5F7` / `#D9DDE6`) in light mode with clean neutral paper (`#FAFAFA` canvas, `#FFFFFF` panels, `rgba(0,0,0,0.08)` hairlines) matching the dark mode graphite/obsidian (`#09090B` / `#0F1014`).
- **Hairline geometry over heavy boxes:** prefer `1px` `rgba` hairlines and spacing shifts over solid opaque borders and drop shadows. Reserve shadows strictly for floating layers (sheets, popovers, command palette).
- **One focal work surface:** keep chrome quiet and shrink framing layers so the user's object (plan, conversation, diff, runs, metrics) owns the screen.
- **One inverse primary CTA per decision:** solid `--text-primary` background with `--text-inverse` foreground. Reserve brand/semantic color exclusively for meaning, data series, and active links — never for idle chrome slabs.
- **Strict typographic discipline:** tight hierarchy, consistent value/unit pairing, `font-variant-numeric: tabular-nums` on every metric/table column, and monospace strictly for paths, IDs, SHAs, commands, and logs.
- **Honest, complete states:** loading, empty, unconfigured, partial failure, and error are designed as first-class surfaces — never flashed interchangeably or left as dead-ends.

---

## 2. Three-Layer Token & Theme Architecture (Single Source of Truth)

Every theme (Light, Dark, and any future high-contrast or brand variant) plugs into one three-layer contract. Feature code and plugins **only** consume Layer 2 and Layer 3 semantic tokens — never raw colors or AntD defaults.

### Layer 1 — Neutral & Semantic Palette (Light & Dark Targets)

| Token | Light (Target) | Dark (Target) | Role |
| --- | --- | --- | --- |
| `--surface-canvas` (`--bg-primary`) | `#FAFAFA` | `#09090B` | Main workspace background (`L0`) |
| `--surface-panel` (`--bg-secondary`) | `#FFFFFF` | `#0F1014` | Distinct panels, inset grouped lists, sidebar (`L1`) |
| `--surface-subtle` (`--surface-grouped`) | `#F4F4F5` | `#13141A` | Control fills, subtle wells, grouped icon tiles (`L2`) |
| `--surface-hover` (`--bg-hover`) | `#EFEFF1` | `#1A1C24` | Row / control hover feedback |
| `--text-primary` | `#09090B` | `#ECEEF4` | Titles, primary data, inverse button fill |
| `--text-secondary` | `#52525B` | `#8A94A6` | Supporting labels, idle nav, timestamps |
| `--text-tertiary` | `#71717A` | `#647084` | Metadata, placeholders (check contrast ≥ 4.5:1 for required text) |
| `--text-inverse` | `#FFFFFF` | `#09090B` | Foreground on inverse primary buttons |
| `--border-hairline` | `rgba(9, 9, 11, 0.08)` | `rgba(255, 255, 255, 0.08)` | Structural dividers, panel outlines |
| `--border-control` (`--border-secondary`) | `rgba(9, 9, 11, 0.16)` | `rgba(255, 255, 255, 0.16)` | Inputs, checkboxes, outlined buttons (visible contrast) |
| `--surface-glass` | `rgba(250, 250, 250, 0.88)` | `rgba(14, 15, 19, 0.88)` | Sticky top bar (`blur(20px) saturate(180%)`) |
| `--surface-glass-strong` | `rgba(255, 255, 255, 0.92)` | `rgba(14, 15, 19, 0.92)` | Mobile bottom dock (`blur(20px) saturate(180%)`) — prevents bleed-through |

**Semantic Status Triplets** (soft tint, restrained border, crisp text, saturated dot):

| Status | `--status-*-bg` (Light / Dark) | `--status-*-border` | `--status-*-text` (Light / Dark) | `--status-*-dot` |
| --- | --- | --- | --- | --- |
| `success` | `#F0FDF4` / `rgba(34,197,94,0.10)` | `rgba(22,163,74,0.22)` | `#166534` / `#86EFAC` | `#16A34A` |
| `warning` | `#FFFBEB` / `rgba(245,158,11,0.10)` | `rgba(217,119,6,0.24)` | `#92400E` / `#FCD34D` | `#F59E0B` |
| `error` | `#FEF2F2` / `rgba(239,68,68,0.10)` | `rgba(220,38,38,0.24)` | `#B91C1C` / `#FCA5A5` | `#DC2626` |
| `info` | `#F4F4F5` / `rgba(148,163,184,0.10)` | `rgba(100,116,139,0.24)` | `#3F3F46` / `#CBD5E1` | `#3B82F6` |

> **Hard semantic rule:** `error` data series (charts, counts, logs, failed runs) MUST use `--status-error-dot` / `--status-error-text`. Never map errors to green, and never render routine informational banners as loud `#1677ff` Ant Design boxes.

### Layer 2 — Surface Elevation Ladder (4 Levels Only)

| Level | Surface | Border / Shadow | Examples |
| --- | --- | --- | --- |
| **`L0` Canvas** | `--surface-canvas` | None | Page workspace |
| **`L1` Panel / Group** | `--surface-panel` | `1px solid --border-hairline` (no heavy shadow) | Section card, inset grouped list, sidebar |
| **`L2` Control / Well** | `--surface-subtle` | Optional `1px solid --border-control` | Inputs, pills, segmented track, icon wells, checkboxes |
| **`L3` Floating Overlay** | `--surface-panel` or `--surface-glass-strong` | `--border-hairline-strong` + `--shadow-sheet` | Modals, bottom sheets, dropdowns, popovers, command palette |

**Invariant:** Never nest `L1` inside `L1`. Content inside a panel uses spacing and `1px` `--border-hairline` horizontal dividers — never another bordered white box.

### Layer 3 — Scale, Rhythm & 1:1 Ant Design Theme Adapter

- **Spacing grid (4px base):** `--space-1: 4px`, `--space-2: 8px`, `--space-3: 12px`, `--space-4: 16px`, `--space-5: 20px`, `--space-6: 24px`, `--space-8: 32px`.
- **Radii:** `--radius-control: 6px`, `--radius-panel: 10px`, `--radius-modal: 12px`, `--radius-sheet: 20px`, `--radius-pill: 9999px`.
- **Typography roles:**
  - `Page title`: `22px / 28px` desktop (`19px / 24px` mobile), weight `600`, `--font-heading`, tight tracking (`-0.025em`), semantic `<h1>`, **strictly typographic (no decorative icon)**.
  - `Section title`: `15px / 22px`, weight `600`, `--font-body`.
  - `Body & form`: `14px / 22px`, weight `400`.
  - `Control / nav / row`: `13px / 20px`, weight `400` (`500` when selected).
  - `Metadata / labels`: `12px / 18px`, weight `400`, `--text-secondary`.
  - `Metric value`: `20px / 28px`, weight `500`, `font-variant-numeric: tabular-nums`; attached unit in `12–13px`, `--text-secondary`, `4px` gap.
- **Control heights:** `28px` compact inline · `32px` desktop toolbar · `36px` form input/button · `44px` minimum touch hit target (`pointer: coarse`).
- **1:1 Ant Design mapping:** Keep a single Studio theme adapter feeding Ant Design `ConfigProvider` (`colorBgLayout`, `colorBgContainer`, `colorBorder`, `colorText`, `colorPrimary`, `borderRadius`, component tokens for `Table`, `Segmented`, `Alert`, `Tag`, `Checkbox`, `Drawer`, `Modal`, `Tabs`). Updating one token updates 100% of shell and plugin UI automatically.

---

## 3. Strict Viewport Guidelines: Desktop · Tablet · Mobile

### Side-by-Side Architecture Matrix

| Rule | Desktop (`>= 1024px`, ref `1440×900`) | Tablet (`768–1023px`, ref `834–900px`) | Mobile (`< 768px`, ref `390×844` iOS/Tauri) |
| --- | --- | --- | --- |
| **Navigation frame** | Monochrome `48–50px` icon rail + smart `240px` secondary panel | Docked `50px` rail + `280px` **overlay** panel | Frosted Top Bar (`52px + safe-top`) + frosted Bottom Dock (`60px + safe-bottom`) |
| **Secondary panel** | Inline **only** if `>= 2` items or real `contextPanel`; **auto-collapsed** for 1-item plugins | Elevated overlay drawer anchored beside rail; closes on navigate/Escape/backdrop | Slide-over drawer triggered by Top Bar, edge swipe, or re-tapping active dock tab |
| **Project context** | **Persistent** compact project switcher pill in shell chrome | **Persistent** compact project switcher pill in shell chrome | Compact monogram pill inside Top Bar (never double-truncated with title) |
| **Page padding** | `24px`, **left-aligned** (`margin: 0`; `narrow`: `840px`, `default`: `1360px`, `wide`: `1600px`, `full`: `100%` canvas only) | `20px` | `16px` + `var(--studio-bottom-inset)` |
| **Above-the-fold budget** | Max **3** chrome layers above primary content | Max **3** chrome layers above primary content | Max **2** chrome layers (`TopBar` → `H1 + action` row) |
| **Breadcrumbs & slogans** | Breadcrumbs only when depth ≥ 3; 1-line quiet description max | Same as desktop | **Hidden** (TopBar already names current context; no decorative slogans) |
| **Collections / tables** | Flat hairline table (`UITable`) | Scrollable table or balanced cards | **Single inset grouped list** (`L1` container + `1px` hairlines; zero nested cards) |
| **Multi-column grids** | Full multi-column (`MetricBand 6×1` at `≥960px` container) | Stack 2-col splits below `960px` container (`MetricBand 3×2`) | Single column (`MetricBand 2×3` above `320px`) |
| **Control sizing** | `32px` toolbar / `36px` form | `36–40px`, no hover-gated actions | `44×44px` hit target, `16px` inputs (prevents iOS zoom) |
| **Navigation copy** | `"Pin to rail"` / `"Customize navigation…"` | `"Pin to rail"` / `"Manage apps…"` | `"Pin to dock"` / `"Manage apps…"` (never `"sidebar"`) |

### Per-Viewport Highlights

- **Desktop (`>= 1024px`):**
  - Left rail stays strictly monochrome (`--surface-panel` + `--border-hairline` edge). Replace saturated blue brand slabs with a restrained monochrome/subtle mark.
  - Give `Apps` and `Marketplace/Plugins` visually distinct `17px` icons.
  - Notification counter uses a corner micro-pill (`min-width: 16px`, `height: 16px`, `tabular-nums`) that never clips digits or obscures the bell.
  - **Auto-collapse rule:** Single-page plugins (`Commit`, `Quality`, `Release`, `QA`) MUST NOT keep a `240px` empty white panel open just to echo their own name. Reclaim that width for the workspace.
- **Tablet (`768px – 1023px`):**
  - Treat tablet as a **focused single-workspace** screen, not a squeezed laptop. Stack 2-column dashboard rows (e.g., Request History + Plugins) into 1 column below `960px` container width so charts stay legible and tags don't wrap into multi-line soup.
  - Overlay panel uses `L3` elevation with Escape/backdrop dismissal.
- **Mobile (`< 768px`, WebKit / Tauri iOS):**
  - Top Bar MUST display the **actual current screen/section** (never generic `"Home"` on `Projects` or `Activity`). When titles are long, prioritize the current screen title and keep the project chip compact (`monogram + chevron` if needed) so **both** labels aren't destroyed by ellipses.
  - Bottom Dock slots: `Home` · Pinned 1 · Pinned 2 (fallback `Activity`, `Workflows`) · `Apps` · `Menu`. **Highlight `Apps`** whenever the user is inside any unpinned app so orientation is never lost.
  - Frosted glass opacity MUST be high enough (`>= 0.90` + `blur(20px) saturate(180%)`) that scrolling content and chart axes never bleed through tab labels.
  - Put `H1` + primary/refresh/filter action on **one horizontal row**; never burn a full `48px` row on a lone `Refresh` button.
  - Honor `100dvh` and `--safe-top` / `--safe-bottom` on every fixed bar, drawer, and bottom sheet.

---

## 4. Canonical Page Anatomy & Header Contract

Every core Studio view and first-party plugin page shares **one non-negotiable opening rhythm** so navigating between `Dashboard`, `Activity`, `Projects`, `Workflows`, `Commit`, `Quality`, `Release`, `QA`, `Analytics`, `Viewer`, `Logs`, `Marketplace`, and `Settings` produces zero horizontal jump and feels like one cohesive product:

1. **Left-aligned `UIPage` rail (`margin: 0`):** Every page anchors its left edge to the exact same `24px` desktop / `16px` mobile inset as `.workspaceBar`. Never center pages with `margin: 0 auto` and never pass ad-hoc `style={{ maxWidth }}` overrides.
2. **Exact 4 width tiers (`UIPageWidth`):**
   - `narrow` (`840px`): Settings, account, security, and single-column forms.
   - `default` (`1360px`): Standard dashboards, lists, observability, marketplace, and all plugin pages.
   - `wide` (`1600px`): Dense multi-column matrices (e.g. API routes).
   - `full` (`100%`): True edge-to-edge spatial canvases only (never ordinary lists or forms).
3. **Strictly typographic `UIPageHeader`:**
   - Single semantic `<h1>` (`22px / 28px` desktop, `19px / 24px` mobile, weight `600`, `-0.025em`) paired with an optional concise 1-line subtitle (`13px / 19px`, `--text-secondary`).
   - **Zero decorative H1 icons** (`icon` prop is deprecated and intentionally ignored). Reserve icons for rail items, buttons, status cues, and row identities.
   - Right-aligned `actions` stay concise and responsive (`width: min(..., 100%)` on selects).
4. **Single hairline separator (never double lines):**
   - **Tabless pages:** `UIPageHeader` draws one bottom `1px` `--border-hairline` (`padding-bottom: 16px`, `margin-bottom: 20px`; mobile `12px / 14px`).
   - **Tabbed pages:** Pass `UITabs` via `UIPageHeader`'s `tabs` prop. **No `<UIDivider>` or border above tabs** — the single hairline under `.ant-tabs-nav` separates header from content, with a monochrome `--text-primary` `2px` active ink bar.
5. **Breadcrumbs & Shared Shell Back Control:**
   - Top-level pages rely on `.workspaceBar` (Desktop/Tablet) and the Mobile TopBar — never duplicate `Home / Section / Leaf` breadcrumbs inside `UIPageHeader`.
   - Sub-routes render **one shared `←` back control** inside `.workspaceBar` / Mobile TopBar automatically; any page or plugin can customize its destination, handler, label, or visibility via `useShellBack({ to, onBack, label, hidden })` from `@kb-labs/sdk/studio`. Never render bespoke inline `← Back` links inside the page body above the title.
6. **Viewport-locked Desktop shell:** `.layout` and the right column stay `height: 100dvh; overflow: hidden;`; `.workspaceBar` is a fixed `44px` flex bar and `.content` is the sole desktop scroll container so chrome never clips banners or shifts submenu coordinates. Full-bleed workspace views (`Agents`, spatial canvases) must fit `100%` of `.content` height — never `100vh`/`100dvh` inside `.content` — so there is zero phantom outer scrollbar.
7. **Card Grid Symmetry & 6-Item Preview Cap:**
   - **Equal-height rows:** Cards in the same horizontal grid row share uniform width and stretched height (`align-items: stretch`, `height: 100%`, footer pinned with `margin-top: auto`). Clamp catalog descriptions to 2 lines (`-webkit-line-clamp: 2`).
   - **Max 6 items in summary/preview lists:** Never dump unbounded 10–20+ row lists inside a dashboard or overview card. Sort by priority (errors/active first), show at most **5–6 rows**, and render a hairline footer with a link to the dedicated page (`View all →`) and/or an inline `Show all (N)` / `Show less` toggle.

---

## 5. Spacing Rhythm & Single Icon Pack Contract

### 5.1 Vertical & Inline Spacing Rhythm (Tokens + `UIText`)

Use the 4px spacing scale (`spacing` / `--space-*`) and `<UIText variant="..." mb={...}>` so text-to-text and component-to-component rhythm stays identical everywhere:

| Relationship | Token / Step | Value | Example |
| --- | --- | --- | --- |
| Page `<h1>` → subtitle | `--space-1` (`mb={1}`) | `4px` | `UIPageHeader` title → description |
| Overline → list/content | `--space-2` (`mb={2}`) | `6–8px` | `PINNED` / `DELIVERY` → rows |
| Section title → subtitle | `--space-1` (`mb={1}`) | `4px` | `UICard` / `UITitle` subtitle |
| Title block → section body | `--space-3` (`mb={3}`) | `12px` | Section heading → table/form |
| Metric label → value → unit → delta | `--space-1` | `4px` | `UIMetricBand` / `UIText variant="metric"` |
| Paragraph → paragraph | `--space-2`–`--space-3` | `8–12px` | Prose, empty states, descriptions |
| Icon → label / sibling toolbar controls | `--space-2` | `6–8px` | Buttons, chips, inline actions |
| Form field → field / Card → card | `--space-4` | `16px` | Form groups, dashboard grid gap |
| Header hairline → first content | `--space-5` / mobile `14px` | `20px` | `UIPageHeader` / `.ant-tabs-nav` margin |
| Major section → section | `--space-6` | `24px` | `UIPageSection` |

### 5.2 Single Icon Pack & Coloring (`<UIIcon>`)

- **One geometric pack:** All icons render from **Lucide** (`strokeWidth: 1.75`, `1em` square, `aria-hidden`) through `<UIIcon name="..." />` (re-exported by `@kb-labs/sdk/studio`). Both canonical kebab-case aliases (`refresh`, `play`, `check-circle`, `activity`, `workflow`, `search`, `settings`, `more-horizontal`, `grip-vertical`, etc.) and legacy `*Outlined` manifest names resolve to the exact same Lucide glyphs in `studio/app/src/components/ui/icons.tsx`.
- **No direct `@ant-design/icons` imports:** Never mix chunky AntD SVGs with thin Lucide strokes.
- **Restrained monochrome coloring:** Default `inherit`, `secondary` (`--text-secondary`), or `tertiary` (`--text-tertiary`); `primary` maps to `--text-primary` (monochrome ink, **not** blue); `accent` maps to `--link` when an explicit accent is intended; `inverse` maps to `--text-inverse`; semantic `success` / `warning` / `error` / `info` map to `--status-*-dot` strictly for meaning.

---

## 6. UI Kit "Pit of Success" Ownership Map

Maintainability comes from encoding rules **once** inside `@kb-labs/studio-ui-kit` (re-exported via `@kb-labs/sdk/studio`):

| Component | Enforces Automatically |
| --- | --- |
| `UIPage` | Container query root (`ui-page`), left-aligned rail (`margin: 0`), viewport-tiered padding, safe bottom inset, 4 width presets (`narrow`, `default`, `wide`, `full`) |
| `UIText` | Semantic typography presets (`page-title`, `section-title`, `card-title`, `body`, `body-sm`, `label`, `overline`, `caption`, `metric`, `code`), `mb` spacing rhythm token, `tabular`, `mono`, `truncate`, `tertiary`/`inverse` colors |
| `UIIcon` | Unified **Lucide** icon pack (`strokeWidth: 1.75`, `1em`), canonical + `*Outlined` registry aliases, monochrome-first `--text-*` and `--status-*-dot` colors |
| `UIPageHeader` | Strictly typographic `<h1>` (ignores deprecated `icon`), concise subtitle, single-row `H1 + actions`, single bottom hairline (tabless) or clean `tabs` slot without double dividers, mobile hiding of breadcrumbs |
| `UITable` | Desktop hairline table; Mobile **inset grouped container** with `1px` dividers (callers return flat row content, never bordered cards) |
| `UIMetricBand` | Container-responsive columns (`6×1` / `3×2` / `2×3` / `1×6`), `tabular-nums`, uniform value + attached unit typography |
| `UIFilterBar` | Inline toolbar on desktop, single `Filters` pill + bottom sheet on mobile with active-count badge |
| `UIAlert` / `UITag` | Soft-tint `--status-*` triplets only; blocks loud raw AntD `#1677ff` boxes and arbitrary palette colors |
| `UISegmented` | Always renders an unmistakable `L2` outer track + `L1` active pill (fixes invisible trackless mode switches) |
| `UIEmptyState` | Enforces honest title + short cause + optional recovery/selector CTA (prevents dead-ends) |
| `UIDrawer` / `UIModal` | `L3` glass/sheet elevation, `20px` mobile top radius, centered `36×4px` grab handle, `32px` circular close button, safe-area footer |
| `UIChartCard` | Standardized chart container with `UISegmented` range selector, automatic `UISkeleton`/`UIEmptyState`, and hairline footer slot |
| `UIField` | Consistent `label + control + hint + role="alert" error` vertical wrapper across all forms |
| `UIConfirmModal` | Standardized confirmation dialog for destructive actions (`Remove`, `Revoke`, `Disable`, `Delete`) |
| `UITimestamp` | Semantic `<time dateTime=...>` with `tabular-nums`, tooltip, and shared `formatRelativeTime`/`formatCompactDateTime`/`formatDuration`/`formatBytes`/`formatShortSha` helpers |
| `UIChart` conventions | Semantic series colors (`error` = `--status-error-dot`), throttled X-axis ticks (4–6 stops by container width), explicit time window & units |

---

## 7. The 11 Hard Bans (Zero Exceptions in PR Review)

Reject changes in design/code review when any of these appear:

1. **No hardcoded colors** (`hex`, `rgb`, `hsl`, AntD `color="green"` / `"blue"`) outside the token source file.
2. **No nested `L1` cards** (no card-in-a-card or triple-bordered mobile lists).
3. **No raw unthemed AntD overlays/banners/tags/segmented controls** bypassing UI Kit wrappers.
4. **No ad-hoc pixel media queries** — import `breakpoints`, `containerBreakpoints`, and `MEDIA_QUERIES` from `@kb-labs/sdk/studio`.
5. **No fake empty states or dead-ends** — never flash empty copy while loading, and never say `"Select X to continue"` without showing the selector or next step.
6. **No mixed languages or leaked viewport copy** — one locale per screen (no RU + EN mix) and no `"sidebar"` wording on mobile.
7. **No barcode chart axes or misaligned numbers** — throttle chart ticks, format SHAs compactly (`7` chars + copy), and apply `tabular-nums` + consistent units everywhere.
8. **No mixed icon packs or direct `@ant-design/icons` imports** — render every icon through `<UIIcon>` backed by the single Lucide registry with semantic token colors.
9. **No Nested Cards / Card-in-a-Card** — never render `<UICard size="small">` or `<UICard type="inner">` inside another `<UICard>`; use hairline-divided rows, flat inset `L2` strips (`--bg-tertiary` + `--border-hairline`), or `UIMetricBand` instead.
10. **No Decorative Card-Title Icons & No Raw AntD Light-Mode Tag Presets** — keep `<UICard title="...">` strictly typographic (excluding functional drag handles like dashboard `grip-vertical`) and pass semantic `variant` props on `<UITag>` (`success` | `warning` | `error` | `info` | `default` | `neutral`), never raw AntD palette names (`cyan`, `blue`, `purple`, `geekblue`, `magenta`, `volcano`, `gold`, `lime`).
11. **No Double Horizontal Underline Tabs** — when a page already uses `UIPageHeader` underline `tabs`, render any secondary sub-tab switcher inside it with `<UISegmented>` rather than nesting a second underline `<UITabs>`.

---

## 8. Keyboard Shortcuts & Native Shell

- **Two explicit tiers (single source of truth in `studio/app/src/utils/hotkeys.ts`):**
  - **Tier A (`shell-modifier`)**: `Mod` / `Alt` combinations (`⌘K`/`Ctrl+K`, `⌘,`/`Ctrl+,`, `⌘\`/`Ctrl+\`, `⌘[`/`Alt+←`, `⌘]`/`Alt+→`, `⌘⇧L`/`Ctrl+Shift+L`). Always matched by physical `event.code` (EN/RU layout-independent) and always yield if a plugin or control already called `event.preventDefault()`.
  - **Tier B (`shell-core-only`)**: single-key (`?`) and `G + <key>` sequences (`G D`, `G A`, `G P`, `G W`, `G M`, `G L`, `G S`). **Disabled automatically** on plugin routes (`/p/*` active plugin pages), inside `[data-kb-plugin-surface="true"]`, inside editable fields/code editors (`.monaco-editor`, `.cm-editor`, `.xterm`), and while overlays/palettes are open so plugins own their shortcuts without conflicts.
- **Native shell modularity (`studio/native/src-tauri/src/platform/`):** Isolate OS-specific webview gestures and menus behind `platform/mod.rs` (`macos.rs`, `ios.rs`, `windows.rs`, `linux.rs` + shared `desktop_common.rs`). Today macOS/iOS enable native `WKWebView` `allowsBackForwardNavigationGestures`; Windows/Linux stay build-ready with `CmdOrCtrl` / `Alt+Arrow` menu hooks.

---

## 9. Headings, States & Plugin Authoring

- **Sentence case headings:** Write page `<h1>` titles and card headings in Sentence case (`Active sessions`, `Change password`, `API tokens`), preserving proper nouns and acronyms (`GitHub`, `REST`, `QA`, `MCP`).
- **Loading states:** Use `<UISkeleton>` for page, card, and panel loads; reserve `<UISpinIndicator>` / `loading` prop strictly for inline button/badge activity.
- **Turnkey plugin guide:** See [plugin-authoring.md](plugin-authoring.md) for copy-paste patterns covering `@kb-labs/sdk/studio` charts, forms, confirmations, responsive tables, formatters, and hotkey coexistence.
- **Forms & inputs:** never block `onPaste` on any input, token, password, or search field; set `spellCheck={false}` and appropriate `autoComplete` on API tokens, `APP_ID`, emails, hostnames, branch names, and code inputs.
- **Scroll containment & URL state:** set `overscroll-behavior: contain` on scrollable drawers, modals, sidebars, and popovers so wheel/touch scroll never leaks to the page behind them; reflect meaningful filter, search, and active-tab state in URL query params so screens survive reload and sharing.
- **Heading & prose wrap:** use `text-wrap: balance` on multi-line page/modal headings and `text-wrap: pretty` on onboarding and empty-state descriptions.

---

## 10. Governance Loop

1. **Design / Build:** Compose with `@kb-labs/sdk/studio` primitives and tokens from this contract + [screens.md](screens.md) + [responsive.md](responsive.md).
2. **Case Check:** Update `docs/qa/scenarios/` first via [intent-flow](../../intent-flow/SKILL.md) whenever user-visible behavior or navigation changes.
3. **Visual & UX Audit:** Capture Desktop (`1440×900`), Tablet (`834–1024px`), and Mobile (`390×844` + native WebView) in Light & Dark and run [kb-labs-product-ux-review](../../kb-labs-product-ux-review/SKILL.md).
4. **Fix Systemically:** When the same flaw appears on 2+ screens, fix the token, theme adapter, or UI Kit component — never patch pages one by one.
