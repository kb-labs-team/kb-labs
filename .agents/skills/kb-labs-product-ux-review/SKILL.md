---
name: kb-labs-product-ux-review
description: Conduct a senior product designer UX/UI review across desktop, tablet, and mobile viewports against Linear/Vercel craft standards. Use when auditing product architecture, navigation, user flows, states, visual consistency, copy/i18n, or readiness before polish waves and releases.
---

# KB Labs Product UX/UI Review

Review a product as a **Staff / Senior Product Designer**, not a CSS linter. Evaluate whether a real user can orient immediately, trust every state, finish their task with minimal friction, and feel calm, coherent craft across desktop, tablet, and mobile.

## Evidence first

Never review from source code or assumptions alone. Inspect **real rendered pixels** across realistic viewports, themes, and states before making claims.

### Mandatory capture matrix

| Dimension | Minimum coverage |
| --- | --- |
| Viewports | Desktop (`1440×900`), Tablet (`834–1024px`), Mobile (`390×844` plus native WebView/Tauri via `agent-desk_hub` when applicable) |
| Themes | Light and Dark (check shell, overlays, and at least one dense + one sparse screen in both) |
| States | Populated, loading, empty, partial failure, unconfigured/blocked, error, **and interactive `:hover` / cursor states** on clickable rows, cards, buttons, and triggers |
| Data reality | Long names, realistic row counts, 2+ digit badge counts, active multi-item filters |

> **Studio capture note:** Studio keeps SSE connections open, so Playwright screenshot scripts must use `waitUntil: "domcontentloaded"` followed by an explicit settle delay rather than `networkidle`.

## The 7-Lens Audit Protocol

Walk the product in order of highest leverage first, down to pixel craft:

1. **Orientation & Information Architecture (IA)**
   - Is active workspace/project/tenant scope unmistakably visible on **every** viewport (desktop, tablet, and mobile) whenever project-scoped data is shown?
   - Are navigation columns earning their width? Flag permanently open 224px sidebars showing a single duplicate item and empty void.
   - Are top-level rail icons distinct at `16–18px`? Are active indicators preserved for nested and unpinned routes? Are there any dead-end routes or misleading `404` recovery links?

2. **Task Flow, Content Hierarchy & Above-the-Fold Economics**
   - Run the **3-second scan test**: can you immediately tell (1) *where you are & scope*, (2) *current health/signal*, and (3) *next decision/action*?
   - Check the **4-tier hierarchy pyramid** and **accent budget**: max 1 solid inverse primary CTA per decision region (0 on read-only views), semantic color reserved strictly for exceptions/data, Tier 4 metadata progressively disclosed (no *Equal-Weight Soup*, *Accent Inflation*, *Premature Exposure*, or *Orphan Data*).
   - Count chrome layers between the top edge and the first piece of useful work (TopBar, breadcrumbs, H1, slogan, tabs, primary CTA, orphan Refresh button, filter rows).
   - Flag redundant framing (breadcrumbs repeating TopBar, decorative slogans, lone `Refresh` rows) and misaligned header actions.
   - Verify the dominant task owns the largest continuous surface and actions sit next to what they change.

3. **State Honesty & Recovery**
   - Check all 6 states: populated, loading, empty, partial failure, unconfigured/blocked, and error.
   - Catch **loading-as-empty flashes** (empty message rendered while data/options are still spinning), **dead-end empty states** (asking the user to select something with no visible selector), and **semantic color lies** (errors painted green, healthy readings shouting in saturated accents).
   - Distinguish zero from unavailable and platform-wide metrics from project-scoped history.

4. **Surface Hierarchy, Interactive Affordances & Structural Discipline (Linear / Vercel Craft)**
   - Enforce one container per region — eliminate card-in-a-card and triple-nested borders.
   - On narrow screens, prefer single inset grouped containers with `1px` hairline dividers over stacked bordered boxes.
   - Keep a calm monochrome graphite frame with at most one inverse primary CTA per active decision. Replace loud legacy framework defaults (thick blue alerts, raw saturated tags) with restrained surfaces and semantic micro-marks.
   - **Mandatory hover & cursor feedback on every interactive element:** verify in the live browser (never from static idle screenshots alone) that every clickable table row (e.g. rows opening a detail card/drawer or navigating), queue item, card, pill, or control displays `cursor: pointer` and a visible `:hover` visual shift (`--surface-hover` / `--bg-hover` or border/ink contrast under `@media (hover: hover) and (pointer: fine)`). Conversely, passive read-only rows and containers must stay cursor-neutral and must not fake clickability.
   - Align comparable metrics with `font-variant-numeric: tabular-nums` and consistent value/unit formatting.

5. **Cross-Viewport Parity & Native Feel**
   - Flag desktop-only copy leaking to mobile (e.g. `"Pin to sidebar"` on a phone with a bottom dock).
   - Check frosted/translucent overlay opacity so scrolling content never bleeds through tab labels.
   - Verify badges do not clip or obscure icons at 2+ digits, touch targets feel generous (`≥44px` on touch), and tablet breakpoints stack grids instead of squeezing charts or wrapping tag soup.

6. **Language, Copy & Terminology Consistency**
   - Follow [copy-and-localization.md](../kb-labs-studio-visual/references/copy-and-localization.md) for transcreation (never literal translation), tone, Slavic 3-form pluralization, and the UI vs. CLI diagnostics boundary.
   - Enforce one canonical vocabulary across shell, `404`, dashboard cards, and settings (e.g. `Apps` vs `Plugins`), keeping do-not-translate terms intact (`Docker`, `Git`, `PR`, `Workflow`, `CI/CD`, `Canary`, `Stable`).
   - Catch mixed-language screens (e.g. Russian sidebar or descriptions alongside English headings/titles), literal translationese, raw CLI/error-code leaks on primary surfaces, and truncated RU labels (25–35% expansion).
   - Run [kb-labs-product-copy](../kb-labs-product-copy/SKILL.md) and [anti-slop-blacklist.md](../kb-labs-product-copy/references/anti-slop-blacklist.md) to catch AI slop and vague marketing phrasing in onboarding, empty states, modals, errors, and public pages.
   - Shorten raw technical identifiers where scanning matters (e.g. 7-char monospace SHA with copy instead of a wrapping 40-char hash).

7. **Accessibility, Contrast & Data Visualization**
   - Verify control contrast on muted surfaces (checkbox borders, hairline dividers, inactive tabs inside frosted bars, secondary text on dark surfaces).
   - Flag unreadable "barcode" chart X-axes with dozens of crowded vertical labels; require throttled ticks, visible units, and clear time windows.
   - Ensure status never relies on color alone and keyboard focus rings remain clearly visible.

## Output contract

- Read [craft-rubric.md](references/craft-rubric.md) to calibrate against the Linear/Vercel/Raycast bar and scan instant-rejection smells.
- Format findings with [report-template.md](references/report-template.md).
- Clearly separate **Observed Defects** (cited to rendered evidence) from **Design Proposals**.
- Always list **What Works (Do Not Regress)** and **Untested States**, and sequence fixes into high-leverage **Execution Waves**.
- For the normative 3-layer token/theme contract, Desktop/Tablet/Mobile rules, UI Kit ownership map, and hard bans, read [design-system.md](../kb-labs-studio-visual/references/design-system.md).
- For UX content hierarchy, the 4-tier pyramid, information accent budget, and screen-archetype reading orders, read [ux-hierarchy.md](../kb-labs-studio-visual/references/ux-hierarchy.md).
- For EN/RU transcreation, the do-not-translate glossary, tone, pluralization, and UI vs. CLI copy boundaries, read [copy-and-localization.md](../kb-labs-studio-visual/references/copy-and-localization.md).
- For implementation tokens, spacing scale, and UI Kit component geometry, follow [kb-labs-studio-visual](../kb-labs-studio-visual/SKILL.md).
- For `sites/web/` pages (tokens, proof blocks, and Vercel web-craft rules), audit against [kb-labs-web-visual](../kb-labs-web-visual/SKILL.md).
- For EN/RU copy rewrites across Studio or `sites/web/`, use [kb-labs-product-copy](../kb-labs-product-copy/SKILL.md).
- Format code-level findings paired with rendered evidence as terse `path/to/file:line — <defect> -> <fix>` lines.
- Before changing user-visible behavior or navigation contracts, follow [intent-flow](../intent-flow/SKILL.md) to update product cases first.
