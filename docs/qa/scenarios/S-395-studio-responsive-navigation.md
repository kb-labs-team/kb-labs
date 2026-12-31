---
id: S-395
title: Studio — responsive mobile and tablet shell with pinned and contextual navigation
persona: solo-developer
area: studio
priority: P1
status: planned
release: false
modes: [local]
surfaces: [studio]
---

## Goal

I can use KB Labs Studio comfortably on iPhone-sized mobile and tablet screens, keep my pinned Apps and active plugin context one tap away, and use overlays and menus without hover or horizontal overflow.

## Prerequisites

Open local Studio with a registered project selected. Test mobile (`390×844`), tablet (`768×1024`), and desktop (`1280×800`) viewports.

## Steps

| # | Action | Expected |
|---|---|---|
| S-395.1 | Open Studio on a mobile viewport (`390×844`). | No fixed desktop sidebar squeezes the content, `document.documentElement.scrollWidth <= window.innerWidth`, the sticky Top Bar shows the Project Switcher, Search, and Notifications, and the Bottom Tab Bar shows primary navigation within the viewport. |
| S-395.2 | Pin one or two contributed Apps (via Apps sheet `More actions` or Settings → Navigation) on mobile, then reload. | Pinned Apps appear directly in the Bottom Tab Bar (up to 2 slots, preserving order and attention indicators) and in a pinned group at the top of the Apps sheet. The pins survive reload. |
| S-395.3 | Open a page or plugin with a contextual panel (e.g. a plugin contributing `PluginContextPanel`, Marketplace, or a multi-page section such as Workflows or Observability) on mobile, open the Context Drawer from the Top Bar trigger (or by re-tapping the active bottom tab), and select a destination. | The Top Bar exposes the contextual panel trigger; tapping opens a slide-over Context Drawer rendering the panel; choosing a destination navigates to that URL and automatically closes the drawer. |
| S-395.4 | Open Studio on a tablet viewport (`768×1024`) and then on a desktop viewport (`1280×800`). | Tablet docks the compact `50px` icon rail and opens the secondary panel as an overlay drawer without squeezing page content (closing on navigation, Escape, or backdrop tap). Desktop preserves the docked rail and collapsible panel behavior from S-362. |
| S-395.5 | Open Search (`UICommandPalette`), a modal (`UIModal`), a drawer (`UIDrawer`), and App row `More actions` on mobile (`390×844`). | Overlays fit within `100dvh` with touch-sized controls and no clipped actions. App `More actions` is visible and operable without hover. |
| S-395.6 | Inspect core Studio sections (Dashboard, Activity, Projects, Workflows, Observability, Marketplace, Settings, Administration) at `390×844` and `768×1024`. | Key information, project context, and primary actions remain readable and reachable without page-wide horizontal overflow. |
| S-395.7 | On mobile (`390×844`), open the Apps navigation sheet, interact with the grab handle and drag upward/downward, then open a left contextual drawer and swipe horizontally toward the left edge (or swipe from the left screen edge to open it). | Mobile bottom sheets support real drag physics via the grab handle and body top (`half ↔ full` snap detents on navigation sheets, pull-down to dismiss with smooth backdrop fade); left contextual drawers support 1:1 horizontal drag-to-dismiss and left-edge swipe-to-open. |
| S-395.8 | On mobile (`390×844`), open the unified Apps sheet, switch between `Apps` and `Workspace`, tap `More actions` (`•••`) on an app, and drag-and-drop reorder two Pinned apps. | Navigation uses one unified `Apps | Workspace` sheet hub with zero duplicate menus between `Apps` and the Account `Menu` sheet; app `More actions` (`•••`) open in a mobile bottom action sheet (never a floating dropdown); dragging a Pinned app handle reorders both the sheet and the Bottom Dock immediately and persists across reload. |
| S-395.9 | In **Settings → Navigation** (`/settings/navigation`) with two or more Apps pinned, reorder pinned items using Move up / Move down controls or drag-and-drop, and unpin an item. | A **Pinned on rail** section lists pinned Apps in active rail order with Move up/down buttons (disabled at boundaries), drag-and-drop reordering, and Unpin. Reordering updates `settings.navigation.pinnedKeys`, immediately reorders the sidebar rail and mobile Bottom Dock, and persists across reload. |
| S-395.10 | Open `UISelect`, `UIDropdown`, `UIPopover`, and `UITooltip` overlays with short trigger labels and long option/content labels in Light and Dark themes (including `/observability/logs` and `/admin/api-routes`). | Select/dropdown popups size to fit option content (`min-width >= trigger`, capped within the viewport with subtle scrollbars) without clipping reasonable option labels, while select triggers keep stable width and do not shift sibling controls when changing selection. Option `description` renders inside the popup list only (never inside the closed trigger). Floating overlays render distinct L3 surfaces with visible hairline borders in both Light and Dark themes. |
| S-395.11 | Trigger interactive state changes (`UIButton` loading, `UICodeBlock` wrap toggle, `UIFilterBar` active filter count, `UISegmented`/`UIBadge`/`UITag` counters) and open the mobile `Filters` bottom sheet on `/observability/logs` at `390×844`. | Control geometry remains stable without horizontal layout shift on state change. The mobile `Filters` bottom sheet stays within `100dvh` above the bottom dock with opaque surface and visible, pinned footer actions (`Reset` / `Done`). |
