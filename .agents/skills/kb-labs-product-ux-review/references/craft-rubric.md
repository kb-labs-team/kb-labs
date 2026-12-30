# Craft Rubric & Instant-Rejection Anti-Patterns

Use this rubric to calibrate a review against **Linear**, **Vercel**, and **Raycast** standards — calm precision, high information density without clutter, honest states, and zero wasted chrome.

## Linear / Vercel / Raycast Craft Bar

| Dimension | Baseline (6/10) | Strong (7.5–8/10) | Linear / Vercel Bar (9–9.5/10) |
| --- | --- | --- | --- |
| **Orientation** | Scope visible on some viewports; occasional duplicate sidebars | Consistent route context and working navigation | Active workspace/project scope always visible at a glance; zero wasted rail width; instant "where am I" on every route |
| **Density & Framing** | Stacked headers, slogans, orphan toolbar rows, nested boxes | Clear hierarchy with some redundant padding | Every pixel earns its keep; header + primary action share one row; zero redundant frames; generous breathing room around the work |
| **Content Hierarchy & Accent Economy** | Equal-weight soup; multiple primary buttons or loud colored defaults | Clear focal area with minor competing accents | Passes the 3-second scan test; crisp 4-tier weight contrast (anchor → signal → surface → progressive disclosure); max 1 primary CTA per decision; semantic color strictly for meaning & anomalies |
| **State Honesty** | Empty text flashes during load; generic error boxes | Distinct empty/error states with retry | All 6 states feel intentionally designed; clear cause, scope, and next step in place; zero dead-ends |
| **Surface & Color** | Raw component-library defaults; loud blue banners/tags | Theme tokens applied; minor inconsistencies | Quiet graphite canvas, hairline structure, single inverse primary CTA, color reserved strictly for meaning & data |
| **Typography & Data** | Mixed value/unit styles; raw hashes; dense X-axes | Clean hierarchy; readable tables | Crisp scale, `tabular-nums` on every metric, uniform units, throttled chart axes, effortless scanning |
| **Cross-Viewport** | Responsive reflow that still feels like shrunk desktop | Dedicated mobile shell; minor parity gaps | Each viewport feels native (desktop keyboard density, tablet balanced grids, mobile frosted dock + inset grouped lists) |
| **Copy & i18n** | Mixed labels (`Apps`/`Plugins`) and occasional RU/EN mix | Mostly consistent terms | One product vocabulary, one locale per view, concise actionable microcopy |

## Instant-Rejection Anti-Patterns

A senior product designer spots these within 3 seconds — flag them immediately with evidence:

| Anti-pattern | Why it breaks trust or craft | Preferred fix |
| --- | --- | --- |
| **Card-in-a-card (or 3× nested borders)** | Eats width on mobile, creates noisy visual static, feels assembled from templates | One container per region; inset grouped list with `1px` hairline dividers |
| **1-item 224px secondary sidebar** | Burns ~16% of laptop width just to echo the page title | Auto-collapse when section has ≤1 item, or host real local tabs/outline inside |
| **Hidden project/workspace scope on desktop** | User cannot tell which project's runs, metrics, or repo they are inspecting | Compact persistent workspace/project switcher pill in shell chrome |
| **Saturated brand slab in quiet rail** | Fights content hierarchy and breaks calm monochrome identity | Restrained monochrome or subtle hairline mark matching the shell |
| **Semantic color inversion (e.g. green errors)** | Destroys split-second diagnostic reading | Bind error series strictly to semantic danger tokens (`--error`) + non-color cues |
| **Loading-as-empty flash** | Makes working screens look broken or unconfigured | Keep skeleton/spinner state until initial fetch resolves |
| **Dead-end empty state** | Tells user `"Select X to continue"` with no visible control to select X | Show the selector, CTA, or setup command right inside the empty state |
| **Barcode chart X-axis** | Dozens of vertical overlapping timestamps become visual noise | Throttle ticks (start / mid / end or 4–6 clean stops) based on container width |
| **Clipped / overlapping badge counts** | Two-digit counters slice digits or cover the icon | Anchor micro-pill cleanly to corner with tabular figures and min-width padding |
| **Raw AntD defaults (thick blue Alert, bright chips)** | Feels like an unthemed 2019 admin panel | Calm grouped surface + dot/hairline status mark + graphite toggle chips |
| **Primary CTA style used for tabs/selected items** | Confuses state with action (black button looks like "Submit") | Reserve solid inverse fill strictly for primary actions; use subtle tint/underline for selection |
| **Desktop copy leaking onto mobile** | `"Pin to sidebar"` on a phone reveals an unadapted port | Viewport-aware copy (`"Pin to dock"`, `"Manage apps…"`) |
| **Low-opacity frosted chrome bleeding text** | Scrolling content collides with tab labels and hurts legibility | Raise surface alpha (`0.88–0.92`) + strong `saturate(180%) blur(20px)` |
| **Mixed-language screen (RU + EN together)** | Immediately undermines product polish and ownership clarity | Keep shell, headings, and descriptions in one consistent locale |
| **Invisible / low-contrast checkboxes & borders** | Breaks scanability and accessibility on light/dark surfaces | Strengthen `--border-secondary` contrast for interactive form controls |
| **Decorative icon next to page H1** | Breaks typographic calm and creates visual inconsistency across plugins | Remove H1 icon; keep `UIPageHeader` strictly typographic |
| **Jumping page left edge / ad-hoc `maxWidth`** | Switching tabs or plugins shifts content horizontally and feels cobbled together | Lock pages to left-aligned `UIPage` (`margin: 0`) using the 4 standard width tiers |
| **Double hairline above `UITabs`** | Creates noisy horizontal banding between title and tab content | Remove `<UIDivider>` above tabs; let `.ant-tabs-nav` own the sole bottom hairline |
| **Custom non-`UIPageHeader` page header** | Drifts in H1 size, spacing, and mobile behavior (e.g. rogue Settings header) | Wrap every view in `<UIPage>` + `<UIPageHeader>` |
| **Duplicate top-level breadcrumbs** | Echoes the persistent desktop workspace bar and adds wasted vertical chrome | Omit breadcrumbs on top-level views; reserve `onBack` / `breadcrumbs` for detail pages |
| **Equal-Weight Soup** | Headings, labels, meta, and status tags compete at the same volume — eye has nowhere to land | Establish crisp 4-tier contrast (`primary` / `secondary` / `tertiary` + scale + whitespace ratio) |
| **Accent Inflation** | Multiple primary CTAs or bright colors on healthy/idle items numb urgency | Cap at 1 inverse primary CTA per decision region (`0` on read-only); reserve semantic color for exceptions/data |
| **Premature Exposure** | Tier 4 details (raw JSON, 40-char IDs, rare toggles, secondary filters) clutter Tier 1/2 | Move supporting details into drawers, expandable rows, `Filters` pills, or `More (···)` menus |
| **Orphan Data** | Bare numbers (`42`, `$1.23`, `18ms`) lack unit, time window, baseline, or next step | Pair metrics with units, timeframe, and delta/context; link anomalies directly to diagnostics |
| **Mixed icon packs / raw AntD icons** | Chunky filled/outlined AntD glyphs next to crisp Lucide strokes ruin product cohesion | Route all icons through `<UIIcon>` backed by the unified Lucide registry (`strokeWidth: 1.75`) |
| **Inconsistent text & component spacing** | Random pixel margins break vertical scan rhythm across screens | Use `<UIText variant="..." mb={...}>` and the 4px spacing scale tokens |
| **Inline bespoke `← Back` links inside page body** | Wastes vertical space and drifts in placement across detail screens | Use the shared shell top-bar back button via `useShellBack({ to, onBack, label })` |
| **Asymmetric card rows / >6-row preview dumps** | Stretches sibling cards into empty voids and buries key signals under scrolling noise | Match row height (`align-items: stretch`, pinned footer), clamp catalog copy to 2 lines, cap summary lists at 5–6 items + `Show all (N)` / `View all →` |
| **Phantom outer scrollbar (`100vh` inside shell)** | Adds useless 44px scroll bounce on empty/full-bleed workspaces (e.g. Agents) | Use `min-height: 100%` / `flex: 1` inside `.content`, never `100vh` |
| **CLI / schema jargon leaking into UI** | Raw keys (`Save llm`, `Url`, `adapter:llm`), protocol descriptions, literal markdown backticks in prose, `[object Object]`, or `120000.0` expose internals instead of guiding people | Humanize labels and 1-line descriptions in the active locale, put nested JSON inside styled `L2` `Advanced (JSON)` accordions, infer clean numeric steps, and remove backticks from UI prose |
| **Withheld wall & repetitive row buttons** | Walls of identical `Withheld` / `Скрыто` rows drown real values; columns of repeated `Configure` buttons add visual noise and drop below `44px` on touch | Fold withheld entries into one Tier-4 disclosure with a link to the actionable screen; replace repeated row buttons with clickable `≥56px` rows ending in a quiet `›` chevron |
| **Dead / missing hover on interactive elements** | Clickable table rows (e.g. opening a card/drawer or navigating), cards, list items, or triggers keep an arrow/I-beam cursor and static background on hover — users cannot tell what is interactive | Enforce mandatory `cursor: pointer` and a visible `--surface-hover` (`--bg-hover`) / border hover state (`--motion-fast --ease-out` under `@media (hover: hover) and (pointer: fine)`) on every interactive element, while keeping passive non-clickable rows cursor-neutral |
