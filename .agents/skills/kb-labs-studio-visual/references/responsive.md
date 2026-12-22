# Mobile & responsive layout

Use these rules for the Studio shell, platform services, and plugin pages. Every rule aims to keep the same product identity, information density, and accessibility across macOS desktop, web browsers, tablets, and iPhone / iOS WebKit.

## Viewport tiers & container queries

Use **viewport tiers** only for shell navigation and global overlays. Use **container queries** (`@container`) inside pages, cards, and plugin views so components adapt to the width they actually receive (whether next to an expanded desktop sidebar, inside a tablet window, or on an iPhone).

| Axis | Tier | Range | Primary use |
| --- | --- | --- | --- |
| Viewport | `mobile` | `< 768px` (target `375–430px`) | Bottom tab bar, sticky top context bar, slide-over drawers, bottom sheets |
| Viewport | `tablet` | `768px – 1023px` | Docked `50px` rail + overlay secondary panel |
| Viewport | `desktop` | `1024px – 1279px` | Docked rail + collapsible panel |
| Viewport | `wide` | `>= 1280px` | Docked rail + expanded panel + full multi-column work surfaces |
| Container | `xs` / `sm` / `md` / `lg` | `320 / 540 / 768 / 960px` | Internal page grids, metric bands, headers, split panes, toolbars |

Import canonical values and media queries from `@kb-labs/sdk/studio` (`breakpoints`, `containerBreakpoints`, `MEDIA_QUERIES`, `resolveViewportTier`). Avoid ad-hoc pixel breakpoints in feature CSS.

## Touch, iOS WebKit & safe areas

- **Hit targets:** under `@media (pointer: coarse)`, interactive controls (buttons, tab items, drawer close buttons, menu triggers, list rows) MUST be at least `44×44px` (or carry equivalent invisible padding).
- **No hover-only critical actions:** row actions (`...` menus, pin/move/hide controls, quick filters) MUST remain visible or reachable via tap on coarse pointers. Hover states enhance desktop; they never gate functionality.
- **No iOS focus zoom:** editable text inputs (`input`, `textarea`, `select`) on mobile touch viewports MUST render at `font-size: 16px` or larger.
- **Dynamic viewport height:** use `100dvh` instead of `100vh` for full-height shells, drawers, and sheets so iOS Safari and `WKWebView` toolbars never clip bottom actions.
- **Safe areas:** include `viewport-fit=cover` in `index.html` and honor `--safe-top`, `--safe-right`, `--safe-bottom`, and `--safe-left` (`env(safe-area-inset-*)`) on fixed top bars, bottom navigation, drawers, and bottom sheets.
- **Zero page-wide horizontal overflow:** keep `document.documentElement.scrollWidth <= window.innerWidth` at every supported viewport. Horizontal scrolling is allowed only inside explicit containers (code blocks, diffs, logs, data tables without `mobileCardRender`, scrollable tab strips).
- **Spacing & padding:** `UIPage` uses `--ui-page-padding` (`24px` desktop, `16px` below `768px`) and adds `var(--studio-bottom-inset, 0px)` so content never sits underneath the mobile bottom tab bar.

## Shell & navigation contract

| Viewport | Shell structure | Contextual panel (`PluginContextPanel`, section sub-nav) |
| --- | --- | --- |
| Desktop (`>= 1024px`) | Docked `50px` icon rail + collapsible `261px` panel (S-362) | Rendered inline inside the panel |
| Tablet (`768–1023px`) | Docked `50px` icon rail; content gets full remaining width | Fixed overlay drawer anchored next to the rail; closes on navigate/Escape/backdrop |
| Mobile (`< 768px`) | Sticky frosted-glass Top Context Bar (`52px + safe-top`) + frosted-glass Bottom Dock (`60px + safe-bottom`) | Slide-over Context Drawer opened from the Top Bar trigger, edge swipe, or re-tapping the active tab; closes automatically on destination select |

### Mobile visual craft

Apply these defaults so Studio feels crisp and deliberate on phones in both light and dark themes:

- **Translucent frosted-glass chrome:** top bar and bottom dock use `--surface-glass` / `--surface-glass-strong` with `backdrop-filter: blur(...) saturate(180%)` and `--border-hairline` dividers (no opaque boxy bars with heavy 1px borders).
- **Bottom sheets & modals:** `20px` top corners, centered `36×4px` grab-handle pill (`--grab-handle`), subtle `--shadow-sheet`, left-aligned title, and a `32px` circular right-aligned dismiss button. Never duplicate the sheet title inside the sheet body.
- **Inset grouped lists & quick tiles:** group Apps, Menu, and Project Picker rows inside rounded `--surface-grouped` containers with `--border-hairline` dividers and `28px` icon wells. Render Pinned Apps as a 2-column quick-tile grid with touch-visible `More actions` controls.
- **Unified bottom dock icons:** wrap each tab icon in a `46×28px` pill container normalizing Ant and Lucide icons to `17–18px`, with a subtle active pill fill (`--accent-pill-bg`) and tactile press scale (`0.92`).
- **Compact top-bar hierarchy:** use a borderless tinted workspace pill (`ProjectContextSelector` compact variant) with a subtle monogram badge separated by `/` from the context trigger, and a circular micro-pill notification badge that never clips the bar.
- **Dark & light parity:** verify both themes on mobile screenshots so hairlines, glass opacity, icon wells, and status marks maintain contrast without heavy shadows.

### Mobile Bottom Tab Bar slots & unified 2-axis model

Mobile separates navigation cleanly along two axes with zero duplicate menus or floating desktop dropdowns:

- **Left edge / contextual drawer:** strictly **current page context** (Agent chat history, Marketplace Installed/Discover/Recent, Workflows sub-pages). Opens via top-left `[|]` trigger, left-edge swipe (`clientX <= 24`), or re-tapping the active tab. Closes via 1:1 horizontal drag-left or destination selection. Single-item plugins never show the drawer trigger.
- **Bottom sheets (`UIDrawer` with real drag physics):**
  - Centered interactive grab handle (`data-testid="ui-drawer-handle"`, `24px` hit zone, `38×4px` pill), pull-down to dismiss with smooth backdrop fade, and optional `snapPoints={[0.62, 0.92]}` (`half ↔ full` detents).
  - **Every mobile picker/action menu uses a bottom sheet** (`Project Switcher`, `Notifications`, and App row `•••` **Action Sheet** with `48px` touch rows and expandable nested groups — never hover submenus or floating `UIDropdown` popovers).

Bottom Dock slots:
1. **Home** — Dashboard, Activity, and Projects.
2. **Slots 2 & 3 (Pinned-first)** — Up to 2 pinned Apps (preserving `pinnedKeys` order and attention dots). Unfilled slots fall back to `Activity` and `Workflows` (or `Observability` when Workflows is disabled).
3. **Apps** — Opens the **Unified Navigation Hub Sheet** (`snapPoints={[0.62, 0.92]}`, `defaultSnap="half"`) with a monochrome `<UISegmented>` switching between:
   - **`Apps`**: `Filter apps`, **Pinned** 2-column quick-tile grid with pointer DnD drag-to-reorder handles (plus `Move earlier` / `Move later` inside the Action Sheet), grouped sections, and `Manage apps` / `Hidden apps` footer.
   - **`Workspace`**: clean single-level core sections list (`Dashboard`, `Activity`, `Projects`, `Workflows`, `Observability`, `Marketplace`, `Administration`, `Settings`).
4. **Menu** — Opens the focused **Account & System Sheet** (account identity, Settings/Navigation links, account actions, Help, Logout) — zero duplicated app trees or duplicate Project Switcher.

Re-tapping an open `Apps` or `Menu` dock tab toggles its sheet closed. Re-tapping an active destination tab with a contextual panel opens that page's left contextual drawer.

## Plugin authoring with `@kb-labs/sdk/studio`

Plugins MUST use the public `@kb-labs/sdk/studio` exports instead of reimplementing viewport listeners or private overlays:

- **Hooks:** `useViewport()`, `useMediaQuery(query)`, `useContainerSize(ref)`, `useHostBridge()`.
- **Page & chrome:** `UIPage` (provides `container-name: ui-page` and safe bottom padding), `UIPageHeader` (responsive wrap + scrollable tabs), `UIStack` (`stackBelow="sm" | "md" | "lg"`).
- **Responsive patterns:** `UISplitLayout` (two-column master-detail on desktop, drawer on narrow screens), `UIFilterBar` (inline toolbar on desktop, `Filters` bottom sheet on mobile), `UIActionOverflow` (buttons on desktop, primary + `More actions` dropdown on narrow screens).
- **Data & overlays:** `UITable` (`mobileCardRender` for card lists on `< 768px`, automatic horizontal scroll wrapper otherwise), `UIModal` (bottom sheet on mobile), `UIDrawer` (safe-area + optional `mobileBottomSheet`), `UICommandPalette` (full-width mobile layout with `16px` input).
- **Contextual navigation panels:** `StudioPanelProps.navigate()` automatically closes the mobile/tablet overlay drawer after navigation when rendered by the host shell.
- **Native host capabilities:** call `useHostBridge()` for `platform` (`'web' | 'macos' | 'ios'`), `openExternal`, `copyText`, `notify`, `haptics`, and optional `openServerSwitcher`. Never branch directly on Tauri globals inside plugin code.
