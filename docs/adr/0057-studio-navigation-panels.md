# ADR-0057: Studio contextual navigation and plugin workspaces

**Date:** 2026-12-15  
**Status:** Proposed  
**Deciders:** KB Labs Team  
**Tags:** studio, navigation, plugins, agents

## Context

Studio needs stable orientation across project work, personal settings and
installation administration. [S-362](../qa/scenarios/S-362-studio-navigation-scope.md)
defines the rail and contextual panel. [S-363](../qa/scenarios/S-363-studio-plugin-contextual-panels.md)
extends that contract to plugin contributions; [S-364](../qa/scenarios/S-364-studio-agent-chats.md)
describes the Agents workspace.

The current Studio V2 registry exposes plugin pages and menus in
`core/plugin-contracts/src/studio.ts` and `manifest.ts`.
`studio/app/src/utils/plugin-navigation.ts` filters menu and page permissions
and groups ordered destinations. `plugin-page-v2.tsx` resolves declared
routes through the federation PageContainer. The sidebar tracks section
history by scope and key in `kb-sidebar.tsx`. Agents currently declares one
page and menu in `plugins/agents/src/manifest.ts`; its session selector uses
a dropdown with a bounded session request. Conversation changes already
load a diff when expanded in `ConversationView.tsx`.

## Decision

The shell owns the rail, project selection and contextual panel. Accessible
manifest applications appear under Apps or as personal pins. Selecting an
application opens its panel and last accessible destination for the user and
project, falling back to the first accessible page. URL navigation and reload
select the matching section. Collapse preserves the page. A pin grants no
access and creates no duplicate destination.

Derive destinations from the authorized registry. Honor both menu and page
permissions, stable IDs and order. Existing menu declarations remain usable;
suppress a parent destination when its child already targets the same page.
Remove unavailable destinations on project or permission changes. Direct
entry must enforce access before loading the remote; a failed remote keeps
the shell available and offers retry. Search uses the same accessible model.
A dynamic panel may supply contextual content; if its module fails, keep the
page usable and show the accessible manifest menu with a retry. Refresh the
model when contributions change. Show accessible attention indicators on the
rail even when another section is open.

A plugin may declare an optional panel module alongside its page and menu
entries. The host supplies the selected project, current route and navigation
capability through public contracts. Panel content may add local context and
attention signals; it cannot change the shell, project selection or permissions.
Validate declarations and keep the static menu as the fallback. Refresh
contributions on install, disable and permission changes.

The host loads plugin pages through Module Federation using the registry's
remote name, entry URL and declared module. The plugin owns the content
within its page. Plugins use public `@kb-labs/sdk/studio` controls and
contracts for typography, theme, status, focus and data access. They do not
import Studio internals or recreate global navigation. The host owns remote
loading and its failure boundary; backend authorization remains authoritative.

Agents owns the chat list and conversation within its page. Keep one
conversation open per workspace, scoped to the selected project. Provide
pin, rename, archive, restore, search and unread indicators; preserve drafts
per chat. Show attachment and paste state in the composer. Display nested
subagent status under the corresponding parent and fetch file diffs on
expansion. Cancel old project streams and ignore late responses after a
scope switch. Use shared UI controls with keyboard focus and clear states.

## Consequences

The registry and route guard must agree on accessible pages; navigation
filtering alone cannot authorize an operation. Plugins need contracts and
storage for chat organization and draft behavior. The proposed cases remain
planned until their observable behavior is verified.

## Alternatives

A separate sidebar per plugin duplicates global controls and obscures
project scope. Hardcoded plugin routes require host changes for every
contribution and bypass manifest ordering.

## Proposed dynamic panel contract

The pilot includes the dynamic panel contract below. Add an optional
`panel` to `StudioConfig` and propagate it unchanged into
`StudioPluginEntryV2` in the registry. The entry is exposed by the same
remote as the pages.

```ts
// @kb-labs/plugin-contracts
export interface StudioPanelEntry {
  entry: string; // e.g. './NavigationPanel'
  attentionEntry?: string;
}

// Add to StudioConfig and StudioPluginEntryV2
// panel?: StudioPanelEntry;
```

Export the component contract from `@kb-labs/sdk/studio`. The host renders
the default export of the declared module with these props.

```ts
export interface StudioPanelProps {
  projectId: string | null;
  pathname: string;
  search: string;
  destinations: ReadonlyArray<{
    id: string;
    label: string;
    path: string;
    queryKeys?: readonly string[];
  }>;
  navigate: (destinationId: string, query?: Readonly<Record<string, string>>) => void;
}

export interface StudioAttention {
  label: string;
}

export interface StudioPanelModule {
  default: React.ComponentType<StudioPanelProps>;
}
```

The host resolves navigation IDs against the current authorized destinations.
Plugins can render contextual controls and links with SDK components. The
host rejects unknown IDs and retains the project selector and rail. Each
destination declares its allowed `queryKeys` in the page manifest and registry.
The host validates query keys against that destination and builds the URL
from the registered route using URLSearchParams. For example, the Agents
page can declare `queryKeys: ['session']` and navigate with
`navigate(destination.id, { session: sessionId })` using its registered page ID.
Plugins cannot supply a URL or override the route.
Personal pins use the existing `settings.navigation.pinnedKeys` user
settings. The Apps list contains accessible unpinned plugins. Both resolve
through the same registry model. Last-destination history is scoped separately
by user and project. A pin cannot grant access.

Load the panel only when its plugin section is selected and expanded.
Validate the registry contribution and filter menu and page permissions
before loading. Use the registry remote name, entry URL and panel entry
through the federation loader, with the same remote version invalidation
as pages. Show the manifest menu while loading. On load or render failure,
retain that menu and offer retry. Page loading and its error boundary remain
independent. On project, permission or contribution changes, discard stale
panel results and recompute destinations. Direct page entry must pass the
same permission check before loading its remote. Backend authorization
continues to govern data operations.

Attention must work while the panel is unmounted. The optional
`attentionEntry` identifies a separate remote export with this contract.

```ts
export interface StudioAttentionModule {
  subscribe: (
    scope: { projectId: string | null },
    publish: (attention: StudioAttention | null) => void,
  ) => () => void;
}
```

The host subscribes only for accessible plugins declaring this entry, once
per plugin and project. The callback replaces the current indicator and
provides its accessible label. Unsubscribe and clear the indicator when
access, project or contribution changes; ignore late callbacks. Failure
removes the indicator and leaves navigation usable. This small module can
subscribe to plugin data without mounting the panel or page.

### Verification

Map navigation and pin restoration to S-363.1–3, permission and scope changes
to S-363.4–5, menu deduplication to S-363.6 and page recovery to S-363.7.
For S-363.8 test independent panel failure and retry. For S-363.9 test
attention with Home active, contribution refresh, subscription cleanup and
late callbacks. Add registry serialization and permission tests at the
integration boundary, and loader and subscription lifecycle tests at the
unit boundary. Keep the case planned until the user outcomes pass.
