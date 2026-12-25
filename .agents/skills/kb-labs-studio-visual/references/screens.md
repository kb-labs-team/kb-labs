# Screen patterns

These are SHOULD defaults. Follow the active scenario for required fields and behavior. Use existing data and actions only.

## Platform services · Workflows and Marketplace

Start with the resource, its scope and what a person can do about its state. Keep shared actions and feedback predictable while choosing the right view for each resource.

- [Workflows](../../../../docs/qa/scenarios/S-021-studio-workflow-runs.md) shows runs in their project context. Preserve supported views. Keep run identity, status, duration and the path to details easy to scan. In a failed run, prioritize the failing step and relevant output. When a plugin initiates a workflow, show the user-facing result in the plugin and link to run diagnostics where supported. Avoid duplicating the full service console.
- [Marketplace](../../../../docs/product/decisions.md#studio-marketplace-opens-on-installed-packages) opens on installed packages. Keep manageable project plugins distinct from read-only platform adapters. Separate installation and lifecycle actions from using the plugin. Keep discovery and the public Registry distinct from installed inventory. Use cards for browsing when they help selection. Preserve failure and retry in place.

## Platform overview · Dashboard

Read [S-120](../../../../docs/qa/scenarios/S-120-studio-dashboard-first-open.md). The first question is whether Gateway needs attention. In a healthy state, read the resource summary first. During a failure, read the global health message and recovery first. Keep Intelligence Dashboard as the page title. Dashboard is the selected navigation item. The project switcher separately identifies the selected project. Preserve the required description, shell and card labels. Keep the description visually secondary.

- One Gateway Process Resources surface. Align the instance ID and resource collection state (`active`) with its heading. Keep health (`healthy`) separately labelled and subdued. The former describes data collection, the latter health. Use one small status mark for normal health. Avoid twin bright badges, a second server icon or another health card.
- One shared band for CPU, RSS, heap, uptime, event-loop lag and active operations. Use equal columns, labels above values and no individual boxes, decorative icons or progress bars that displace a value. Preserve order and units. For six readings use the table below.

  | Available width inside the band | Columns × rows | Example |
  | --- | --- | --- |
  | 960 px and above | 6 × 1 | 1040 px |
  | 540 px to below 960 px | 3 × 2 | 820 px |
  | 320 px to below 540 px | 2 × 3 | 400 px |
  | Below 320 px | 1 × 6 | 300 px |

  For a 900 px band, row one contains CPU, RSS and heap. Row two contains uptime, event-loop lag and active operations. Measure the band after sidebar and padding. Use fewer columns if text or zoom requires more room.

- Where Top Operations exists, follow the band with aligned rows for operation, request count and average duration. Give names flexible width and numeric columns stable widths. Preserve the ranking. A chart may supplement these rows when a trend is available.
- Gateway resources and discovered plugins are platform-wide. Project REST Request History belongs to the selected project. Keep its scope and cumulative units visible beside the plot. Preserve gaps and unavailable states. Never imply that selecting a project filters Gateway metrics.
- Keep the Health banner distinct from the snapshot. Degraded checks, not-ready reasons and unavailable health details have different meanings. Preserve Details and Retry where supported.

## Business plugin · Commit

Read [S-123](../../../../docs/qa/scenarios/S-123-studio-commit-plugin-page.md). Lead with the selected repository's work. Keep the existing scope selector when applicable and the Commit Plan and Files tabs together. No KPI strip, welcome hero or nested card around each tab.

- Commit Plan gives the generated plan the main reading column. Put Generate plan in the plan toolbar while relevant. Keep options near the action and the result in place. If no adapter is bound, show `LLM adapter required` with the supplied `kb adapter bind` hint where the plan would appear. Do not show a fake empty plan.
- Files uses aligned paths and Git status. Preserve file names when directories are long. Make the complete path accessible. Keep status text visible without color.

## Business plugins · Agents and other tasks

For Agents, keep the current session, conversation and composer together. Session navigation stays local. Project identity comes from Studio. Preserve the active conversation when showing tool details, and keep messages and actions associated with their session. The user should find the answer or next input before infrastructure metadata.

For a new plugin, state the user outcome in one sentence and sketch the initial, working, result and blocked states around the same object. For example, a review tool can put a finding beside the affected lines, with the next decision beside that finding. A generic list of backend jobs would obscure that decision.

For other plugins, choose the actual work surface first. Let diffs, conversations, editors and canvases use available space. MAY use an inspector for selected details when the workflow supports one. On narrow layouts keep the active work first and secondary detail reachable. Do not add a rail merely to resemble an IDE.

## Manage people and configuration

Read [S-106](../../../../docs/qa/scenarios/S-106-studio-user-administration.md). A table is appropriate when comparing people. Lead with the tenant's people and one Invite action. Keep email, role and status aligned. Show pending invitations with expiry and their own actions. Keep a changed role or disabled state visible on the affected row. Avoid totals tiles, repeating Invite per row or a wall of colored action buttons.

For settings, group by the outcome a person controls. Place the current value, scope, consequence and validation together. Keep the save action with its group or the form it submits. Separate destructive actions from routine saves. On narrow layouts stack label, field and help in that order. Preserve existing save semantics.

- **Platform adapters (`/admin/platform/adapters`):** Group capabilities by human mental model (`AI & Models`, `Data & Storage`, `Observability & Notifications`) inside `L1` hairline panels with clickable `≥56px` rows ending in a quiet `›` chevron (avoid columns of repeated `Configure` buttons and sub-`44px` mobile touch targets). Keep `0` primary buttons on the overview list. Open a focused `UIDrawer` / mobile bottom sheet (`44px` equal-width footer buttons, concise `Save` CTA) with humanized labels, same-locale explanations, read-only secret presence dots, and styled `L2` `Advanced (JSON)` accordions. Show a restrained Pending Restart bar when staged changes await activation.
- **Plugin settings (`/marketplace/settings`):** Wrap each schema section in a matching `L1` panel. Use compact horizontal rows for toggles, short numbers, and short enums, and stacked rows for long text or tag-chip editors. Keep provenance notes quiet and inline (`Inherited from platform` / `Customized` + `Reset to inherited`), and reveal a sticky floating unsaved-changes bar (`Discard` + single inverse primary `Save changes`) only when dirty.
- **Platform vs project scope in shell chrome:** Omit project breadcrumb suffixes on platform-scoped admin routes (`/admin/platform/*`) so platform-wide changes are never misread as project-scoped.

## Inspect runs and logs

Give the selected run, result and failing step priority. Use a compact timeline or ordered rows for steps and a continuous reading area for output. Align time, source and message as in the KB Labs site terminal. Keep filters local to their results. Preserve timestamps and copyable content. Avoid one card per log line or automatically scrolling people away from the passage they are reading.

## Discover or start

A catalog MAY use cards for independently selectable plugins with identity, purpose, installation state and relevant action. Keep repeated metadata aligned. A sparse first-use view MAY use a small branded illustration or soft blue wash with one clear next step. Retire that decoration once content arrives. An empty search result should keep the query and offer a way to adjust it.
