# Visual defaults

Use these SHOULD targets for new work. Values are CSS pixels at default zoom. Prefer the closest shared control size over local overrides. Read [Studio variables](../../../../studio/app/src/styles/variables.css) for values and [site styles](../../../../sites/web/apps/web/app/globals.css) for brand context. The two palettes already align.

## Type and rhythm

| Role | Size / line height | Weight | Use |
| --- | --- | --- | --- |
| Page | 20 / 28 | 600 | One `--font-heading` title |
| Section | 15 / 22 | 600 | A distinct task or scope |
| Body and form | 14 / 22 | 400 | Reading, help, editable values |
| Navigation, rows, controls | 13 / 20 | 400, 500 selected | Repeated items |
| Metadata | 12 / 18 | 400 | Units, labels, timestamps |
| Metric | 20 / 28 | 500 | Comparable values with tabular figures |

Use `--font-body` below the page title. Use the shared monospace stack for paths, IDs, commands and output. Reserve stronger weights for hierarchy. Keep numeric precision from the source. Align numeric columns right and keep units attached. Let translated labels wrap. Never shrink critical text to force a fit.

Use 4 between label and value, 8 between icon and label or adjacent actions, 12 between related controls, 16 inside panels and 24 between sections. Start desktop content at 24 from the edge and compact layouts at 16. Align titles, content and tools to common edges. Keep prose and forms near 65 characters per line. Give tables and editors available width.

## Shell and surfaces

- Use `--bg-primary` for the workspace, `--bg-sidebar` for navigation, `--bg-secondary` for distinct surfaces. Prefer spacing within a surface. Use one 1 px `--border-primary` divider between regions. Use `--border-secondary` for stronger boundaries when needed. Reserve shadows for floating content. Avoid cards inside cards, elevated metric tiles and repeated framed headings.
- Start at 224 sidebar width, 32 row height, 10 horizontal inset, 6 radius and 16 icon. Keep the existing collapse and navigation behavior. Use `--text-secondary` for idle navigation, `--bg-hover` on hover and `--bg-tertiary` with a 500-weight `--text-primary` label for selection. Icons inherit their label. Ensure selection is distinguishable even where hover and selected backgrounds coincide. Keep the keyboard focus outline independent.
- Group navigation by work people recognize where the product allows. Keep search, switchers and profile visually quieter than the current task. Preserve required profile and footer details. Avoid a saturated blue slab, outlined boxes around every utility and persistent floating overlays covering Help.
- Default radii are 6 for controls, 8 for panels and 12 for dialogs. Keep nested content flat. MAY use a faint grid for a spatial canvas or a restrained brand gradient for first use. Keep tables, forms, logs and dashboard backgrounds plain.

## Actions, color and motion

- Use [UIButton](../../../../studio/ui-kit/src/core/UIButton.tsx) semantics. Give at most one action primary emphasis per active decision. Target a solid inverse action using `--text-primary` as fill and `--bg-primary` as foreground, like the site's Install action. Use `default` for an outlined alternative and `text` for quiet utilities. Reserve `danger` for destructive intent. This is a theme target. Verify actual rendering before assuming a variant matches it.
- Start at 32 control height in toolbars and 36 in forms. Keep icons 16 with a consistent outline family, 8 gap and inherited color. Use [UIIcon](../../../../studio/ui-kit/src/core/UIIcon.tsx) where available. Icon-only buttons MUST have an accessible name, visible focus and discoverable meaning. Enlarge hit areas for touch.
- Reserve `--link` for interactions and focus where contrast permits. Use `--text-primary` for normal values. Keep healthy status text quiet. Use a small semantic mark plus text or [UITag](../../../../studio/ui-kit/src/core/UITag.tsx) with `variant="success"` when a tag helps scanning. Avoid `color="green"` and raw palette presets. Never use bright success fills for ordinary metrics. Use warning and error emphasis on the affected item with a reason and available recovery.
- Color MAY distinguish chart series and syntax. Keep series colors stable across filters, pair them with labels or line patterns and keep status colors meaningful. Show time window, units and scale where relevant. Avoid decorative charts and invented trends.
- Use 120 ms for hover or press feedback and 180 ms for an overlay transition. Keep focus immediate. Avoid animated counters, idle pulsing, staggered row entrances and layout shifts during refresh. Respect reduced motion and retain textual progress.

## Dialogs

- Keep dialogs as one flat surface with a 12 px radius and a subtle 1 px outline. The shared UI Kit modal owns the shell geometry; callers own the content and actions inside it. Avoid adding another shell inset around the dialog body.
- Align the title and close control. Use 20 px top and side inset for the header, reserve space at the title's right edge for the close control, and leave 16 px between the title and the first field. Keep body and footer 20 px from the sides on desktop and 16 px on narrow screens.
- Keep the footer on the same surface as the body, with actions aligned right and about 20 px after the last content. Let long content scroll inside the dialog while the close control and footer remain available. A titleless dialog reserves room for its close control; a footerless dialog keeps the body bottom inset.
- Apply dialog radius, title type and surface colors through the shared theme. Keep shell spacing in the UI Kit modal styles so Ant's default padding does not stack on top of it. Leave Ant's static confirm helpers on their standard geometry.

## Shared navigation controls

Use `UITabs` for content navigation and `UISegmented` for mutually exclusive modes or time ranges; plugin pages consume these through the SDK. Do not build locally styled button arrays for tabs or mode selection. Preserve URL state, the current selection, accessible labels and keyboard operation. Keep actual actions, filters and breadcrumbs as their existing controls.
