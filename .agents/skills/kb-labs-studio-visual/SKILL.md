---
name: kb-labs-studio-visual
description: Design, implement, or review the visual hierarchy, layout, density, typography, and interaction states of KB Labs Studio, its UI Kit, and plugin pages. Use for Studio screenshots, redesigns, new screens and visual consistency reviews.
---

# KB Labs Studio visual design

Studio is where people do their work. Let the work give each screen its shape. A commit plan deserves a reading surface, a run needs a timeline or log, and people comparing permissions need aligned rows. Keep the KB Labs site’s cool graphite, crisp type, inverse primary action and precise technical details. Keep Studio's information density.

## Separate the shell, platform services and business plugins

Classify the work by its purpose. Record data scope separately. A platform service can operate on one project and a plugin can expose settings. People can use both in the same session.

| Layer | Owns | Design priority |
| --- | --- | --- |
| Studio shell | Global navigation, project switcher, account, global feedback | Predictable orientation and a stable frame |
| Platform services | Workflows, Marketplace and other shared capabilities | Consistent scope, lifecycle, actions, diagnostics and recovery across services |
| Business plugins | User outcomes such as reviewing a commit plan or continuing an agent session | A task-specific workspace that keeps inputs, work in progress and results connected |

These are design responsibilities. They do not determine package placement, route prefixes or loading strategy. Check product decisions and the actual route or manifest before implementation. Never infer ownership from a directory name or use a legacy route as a template for new pages.

**MUST share** typography, semantic colors, control and focus behavior, spacing scale, status meanings and accessibility across all three layers. A plugin MUST keep the host shell intact. No second global sidebar, project switcher, theme reset or private button system. A local repository scope or session navigator is appropriate when it controls a distinct object.

**MAY vary** the inner layout, domain vocabulary, local tools, visualization and interaction sequence. Keep plugin branding within the content, such as a recognizable mark or domain illustration. Do not recolor the shell or redefine success, errors or focus. Do not impose platform inventory tables or service health summaries on plugin work by default.

## Choose the composition before the components

1. Name the object, scope, decision and most important outcome. List what must stay visible together. Identify what takes priority when something fails.
2. Read [design system contract](references/design-system.md) for the normative 3-layer token/theme architecture, Desktop/Tablet/Mobile rules, UI Kit ownership map, and 11 hard bans. Read [motion & keyboard standards](references/motion-and-keyboard.md) for the hybrid motion tokens, interactive state matrix, disabled AntD wave, `UIKbd`, `useKeyboardList`, and `useScopedHotkey`. Read [plugin authoring standard](references/plugin-authoring.md) when building or migrating plugin pages (ready-made `UIChartCard`, `UIMetricStrip`, `UIKeyValueList`, `UICodeBlock`, `UIStatusBadge`, `UIField`, `UIConfirmModal`, `UITimestamp`, formatters, `useAsyncAction`, `studio-standards` devkit check, states, and hotkeys). Read [UX content hierarchy & information accents](references/ux-hierarchy.md) for the 3-second scan test, 4-tier hierarchy pyramid, accent budget, and archetype reading orders. Read [copy, tone & localization](references/copy-and-localization.md) for EN/RU transcreation, the do-not-translate technical glossary, UI vs. CLI diagnostics boundaries, pluralization, and string expansion rules. Read [screen patterns](references/screens.md) for the relevant task, [visual defaults](references/visual.md) for current token values, and [mobile & responsive layout](references/responsive.md) for touch, WebKit, and pinned/contextual mobile navigation. For a hybrid screen, choose one dominant task and put supporting tools beside its content.
3. For a critique, use [review checks](references/review.md) to rank visible issues and give concrete fixes. For a design, specify reading order, placement, normal and exceptional states and narrow layout. For an implementation, run the same review after rendering.

**MUST** rules preserve meaning, access and product identity. **SHOULD** rules are the default design. Explain a departure through a task constraint, accessibility need or existing contract. **MAY** marks optional treatments. Values are design targets, not claims about shipped CSS.

## MUST preserve

- The current project, repository, tenant or platform context and the scope of each action. Never label Gateway process readings as project data. Administration and plugin work share a shell. Do not invent role switches, separate navigation trees or permissions.
- The information needed for a decision. Reduce repeated framing before removing data. Do not hide required values, recovery actions or essential controls behind hover, extra clicks or icon-only shorthand.
- The distinction between success, absence, pending work and failure. Never infer health from missing data or replace an unavailable reading with zero.
- Existing product contracts. For visible changes follow [intent-flow](../intent-flow/SKILL.md), check [decisions](../../../docs/product/decisions.md) and [cases](../../../docs/qa/scenarios/) first. The examples below describe layouts, not permission to change behavior, copy, routing or available actions.
- Studio tokens and shared UI Kit semantics. Plugin pages consume the public `@kb-labs/sdk/studio` surface and contracts only. Check exports. Address missing shared styling in the kit or theme when in scope. Never import site CSS or Studio internals into a plugin.

## SHOULD keep the shell quiet

Keep a stable place for project selection, navigation and global status. Let the current object or result occupy the largest continuous area. Put actions next to their target. A read-only view can have zero primary buttons. Avoid the interchangeable sequence of title, slogan, KPI tiles, filter bar and boxed table. If swapping the title could turn Commit into Users, revisit the composition.

## SHOULD lead with hierarchy and accent discipline

Run the 3-second scan test and apply the 4-tier hierarchy pyramid in [ux-hierarchy.md](references/ux-hierarchy.md): anchor context quietly (Tier 1), spotlight 1–2 dominant signals (Tier 2), give rows clean 3-level contrast (Tier 3), and progressively disclose raw IDs, JSON, and rare controls (Tier 4). Keep a strict attention budget — max 1 solid inverse primary CTA per active decision region, and reserve semantic color strictly for meaning, anomalies, and data series.

- Follow **Section 6 — Human-First Interface Explanations & Microcopy** in [ux-hierarchy.md](references/ux-hierarchy.md): translate raw config/CLI keys into plain same-locale labels and 1-line outcome explanations, state scope/provenance/effect timing/secret rules right in place, fold `Withheld` walls into Tier-4 disclosures, and keep nested JSON inside styled `L2` accordions.

## SHOULD write native, outcome-led copy

Follow [copy-and-localization.md](references/copy-and-localization.md) when drafting or translating EN/RU strings: transcreate rather than translating word-for-word, keep canonical technical terms (`Docker`, `Git`, `PR`, `CI/CD`, `Workflow`, `CLI`, `API`, `SDK`, `Canary`, `Stable`) intact, reserve raw flags and error codes for Tier 4 disclosures, design for 25–35% Russian string expansion, and use 3-form Slavic pluralization (`1 пакет` / `2 пакета` / `5 пакетов`). Use [kb-labs-product-copy](../kb-labs-product-copy/SKILL.md) for anti-slop checks on onboarding flows, empty states, modals, and error copy. Public website and docs work (`sites/web/**`) belongs to [kb-labs-web-visual](../kb-labs-web-visual/SKILL.md).
