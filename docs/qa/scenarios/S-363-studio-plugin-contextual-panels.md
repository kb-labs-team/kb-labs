---
id: S-363
title: Studio — Navigate plugin pages in the contextual panel
persona: solo-developer
area: studio
priority: P1
status: planned
release: true
modes: [local, secured]
surfaces: [studio]
---

## User value

As a developer I can find the pages of an enabled project plugin in its
contextual panel and keep my place when switching sections or projects.

## Prerequisites

- [ ] Register projects A and B. Enable a plugin with multiple Studio pages in A only.
- [ ] In secured mode use identities with and without the page permissions.
- [ ] Use a plugin fixture with ordered pages, menu entries and a restricted page.

## Steps

| # | Action | Expected |
|---|---|---|
| S-363.1 | Select A, open Apps and select the plugin. Open its second page. | The contextual panel lists the plugin's accessible destinations in manifest order. The selected page, panel highlight and URL agree. The project selector stays on the rail. |
| S-363.2 | Switch to Home and back to the plugin, then reload and use browser Back and Forward. | The section restores its last accessible destination for this user and project. The URL determines the active section after reload and browser navigation. |
| S-363.3 | Collapse and expand the panel, then navigate using keyboard focus on the rail. | The current page remains open when collapsed. Rail labels are available on focus and hover. Selecting the plugin restores its panel. |
| S-363.4 | Open the plugin with the restricted identity, then enter the restricted page URL directly. | The restricted destination is absent from navigation and search. Direct entry explains access is denied without loading the remote page. An accessible page remains reachable. |
| S-363.5 | Disable the plugin or switch to B while its page is open. Return to A and enable the plugin again. | Unavailable destinations and pins disappear. The section falls back to its first accessible destination or Apps if none exists. B never displays A's plugin data. Restoring access makes the plugin discoverable again. |
| S-363.6 | Open a plugin with existing menu declarations, including a parent targeting its first child. | Existing menus provide ordered destinations without duplicating the first page. Existing links still open their intended pages. |
| S-363.7 | Open a contributed page whose remote fails to load, then retry after restoring it. | Studio keeps the shell and shows a page load failure with retry. Retrying loads the page when the remote is available. Other destinations remain usable. |
| S-363.8 | Open a plugin with a dynamic panel module, then make that module fail while its page remains available. | The page stays usable. The panel falls back to the accessible manifest menu and offers retry for the dynamic panel. |
| S-363.9 | While Home is open, trigger an attention event for a plugin. Reload the plugin contribution while another section is open. | The plugin rail destination shows an attention indicator with an accessible label. Opening it shows the updated panel; removed or inaccessible destinations disappear without duplicate entries. |
