# UX Content Hierarchy, Information Accents & Product-Designer Vision

Visual tokens make a product look clean; **content hierarchy and attention economy** make it feel *effortlessly expensive* — like a Staff Product Designer organized every screen around how humans actually scan and decide.

Read this guide before designing or reviewing any Studio view, dashboard, or plugin workspace. Pair it with [design-system.md](design-system.md) for tokens/layout rules and [kb-labs-product-ux-review](../../kb-labs-product-ux-review/SKILL.md) for audit scoring.

---

## 1. The 3-Second Scan Test

Every screen must answer three questions within **3 seconds** — before the user reads a paragraph or clicks a dropdown:

1. **Where am I & what scope?** (Shell bar, project/repo chip, page title)
2. **What is the current health or signal?** (The dominant metric, anomaly, status, or artifact)
3. **What requires my decision or action next?** (The single primary action, recovery step, or reviewable item)

If any of those three answers requires hunting across nested boxes, scrolling past chrome, or parsing equal-weight text, reorder and quiet down the layout.

---

## 2. The 4-Tier Content Hierarchy Pyramid

Organize every screen into four deliberate layers of visual weight. Never give elements from different tiers the same contrast, font weight, or border emphasis.

| Tier | Role | Visual Treatment | Examples |
| --- | --- | --- | --- |
| **Tier 1 — Context Anchor** | Quiet, fixed frame explaining *where* you are and *which object/scope* is loaded | Left-aligned on the shared rail, monochrome, low visual noise | `.workspaceBar`, `UIPageHeader` `<h1>` + 1-line subtitle, compact project/scope switcher |
| **Tier 2 — Primary Signal / Focal Object** | The single dominant answer or artifact the screen exists for (**1–2 max per viewport**) | Highest contrast (`--text-primary`), crisp scale (`20–22px` metrics with `tabular-nums`), semantic color **only** when abnormal or active | Primary KPI/anomaly, failing run summary, commit plan, active chat thread, release readiness |
| **Tier 3 — Actionable Work Surface** | Structured list, table, timeline, or diff where users compare and pick the next item | Clean hairline dividers and strict 3-level row contrast: `--text-primary` (entity/value) → `--text-secondary` (supporting meta/time) → `--text-tertiary` (IDs/paths/hints) | Runs table, projects list, events log, changed files, test suite checks |
| **Tier 4 — Supporting Metadata & Progressive Disclosure** | Detail needed only after choosing a row or troubleshooting | Quiet, muted, collapsed or **on-demand** — never competing with Tier 2 | Raw JSON payloads, 40-char SHAs, verbose stack traces, secondary filters, destructive/rare actions inside drawers, `Filters` pills, or `More (···)` menus |

**Rule of thumb:** Blur your eyes at the screenshot (the squint test). Tier 2 should pop first, Tier 3 should read as calm aligned rhythm, and Tier 1 should anchor the top-left effortlessly. If everything blurs into a uniform gray wall or scattered bright dots, the hierarchy is broken.

---

## 3. Information Accent Budget (Attention Economy)

> *"When everything is accented, nothing is."*

Treat visual emphasis like a finite budget per viewport:

- **Primary CTA budget:** At most **1** solid inverse primary button (`--text-primary` fill, `--text-inverse` label) per active decision region. Read-only views (dashboards, logs, analytics overviews) work best with **0** primary buttons — use quiet secondary/text controls instead.
- **Semantic color budget:** Reserve red/amber/green/blue strictly for **meaning, exceptions, and data series**. A healthy baseline belongs in calm monochrome (a crisp `6–8px` dot or quiet text is enough); never paint routine info banners or normal counts in saturated `#1677ff` or green slabs.
- **Typographic hierarchy before boxes:** Create separation with weight (`600` vs `500` vs `400`), color step (`primary` / `secondary` / `tertiary`), and **whitespace ratio** (tight `4–8px` inside a label+value group, generous `20–24px` between distinct sections) before reaching for borders or pills.
- **Number honesty & context:** Pair every headline metric with its **unit** and **reference frame** (time window, baseline, or comparison delta) using `tabular-nums`. A bare number without context forces mental guesswork.
- **Selection ≠ Action:** Reserve solid high-contrast fills for actions (`Run`, `Publish`, `Add project`). Represent selected tabs, chips, or active rows with subtle fills, monochrome underlines, or text contrast — never as primary CTA buttons.

---

## 4. Product-Designer Vision by Screen Archetype

Let the job of the screen dictate its reading order and dominant accent:

| Archetype | Studio / Plugin Examples | Optimal Reading Order | Accent Strategy |
| --- | --- | --- | --- |
| **Command Center / Telemetry** | `Dashboard`, `Analytics Overview`, `AI Spend` | **State first → Trend second → Breakdown third** | Healthy baseline stays calm; anomalies, error spikes, and cost jumps immediately claim attention. `0` primary CTAs. |
| **Triage & Queue** | `Activity`, `Workflows Runs`, `Incidents` | **Needs attention → In-progress → History** | Consistent scannable row grammar: `Identity (primary) · Semantic Status (dot/quiet tag) · Muted Time (right-aligned, tabular-nums)`. |
| **Execution & Pipeline** | `Commit`, `Release`, `QA`, `Quality` | **Scope & Readiness → Focal Artifact → Single Primary Decision** | Keep scope selector compact in header; place the one primary commit/run/release action next to what it governs. |
| **Collection & Inspector** | `Projects`, `Marketplace`, `Logs`, `Viewer` | **Quiet Filter Bar → High-Signal Rows → Split / Drawer Inspector** | Push long paths, raw JSON, and secondary metadata into Tier 4 inspector drawers so rows stay crisp and comparable. |
| **Settings & Governance** | `Settings`, `Security`, `API Tokens` | **Narrow `840px` measure → Hairline rows → Isolated Danger Zone** | Label + clear consequence on the left, control on the right; separate destructive actions cleanly at the bottom. |

---

## 5. Red-Flag UX Smells to Catch Immediately

- **Equal-Weight Soup:** Headings, labels, metadata, and badges share nearly identical size, weight, and contrast — the eye has nowhere to land.
- **Accent Inflation:** Multiple solid primary buttons, glowing colored pills for normal states, or competing bright icons turning calm tools into Christmas trees.
- **Premature Exposure:** Dumping Tier 4 controls (raw configs, secondary filters, verbose IDs, rarely used toggles) directly into Tier 1/2 above the fold.
- **Orphan Data:** Showing a metric (`42`, `$1.23`, `18ms`) with no time window, baseline, comparison, or obvious next step when something looks wrong.
- **Template Sameness:** Swapping the title turns one plugin into another because every screen blindly stacks `Title → Slogan → 4 KPI boxes → Filter bar → Boxed table`. Shape the page around its actual decision.
- **Unbounded Preview Lists (>6 rows) & Asymmetric Card Rows:** Dumping 17+ items into a dashboard card stretches its sibling into a black void and breaks scanning. Cap summary lists at 5–6 priority-sorted rows with `Show all (N)` / `View all →`, and stretch horizontal card rows to equal height with 2-line clamped descriptions.
- **Phantom Viewport Overflow (`100vh` inside shell):** Using `100vh`/`100dvh` inside `.content` adds an unnecessary 44px scrollbar on short or full-bleed screens (like chat workspaces). Always size inner containers to `min-height: 100%` / `flex: 1`.
