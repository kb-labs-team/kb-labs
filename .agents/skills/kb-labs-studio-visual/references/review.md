# Review a Studio screen

> **Full product UX/UI audit:** For cross-viewport reviews (desktop, tablet, mobile) covering IA, state honesty, Linear/Vercel craft calibration, copy/i18n, and prioritized polish waves, use [kb-labs-product-ux-review](../../kb-labs-product-ux-review/SKILL.md).

Report the task, highest-impact findings, concrete corrections and what was checked. For each finding point to a visible element, the decision it interferes with and the smallest fix. Distinguish observed defects from proposals. Do not claim a live test from a screenshot.

## Check the boundary

Identify the shell, service or plugin responsibility and the scope of the data. In a service, can someone tell which resource will change and how to recover? In a plugin, can someone finish the business task without learning the platform internals? Compare the same action and state across both. Flag duplicated global controls, private styling and forced uniform page layouts. A workflow run can be the main object in Workflows and supporting evidence in Commit.

## Quick rejection checks

| If you see | Check or change |
| --- | --- |
| The same summary tiles above every page | Remove speculative summaries. Give the plan, people, output or selected object first place. |
| A metric has a card, colored icon, tag and green value | Keep label, value and unit in the shared group. Put status on its owner. |
| Page, panel and inner header repeat the same identity | Retain required wording, lower supporting metadata and combine redundant framing. |
| The selected menu item dominates the result | Check the quiet selected style against hover and keyboard focus. |
| A sparse screenshot looks cleaner because details disappeared | Compare the fields and actions with the case and original. Restore missing scope, units, recovery and comparison data. |
| Normal, empty and failed views look alike | Name what happened and expose the supported next step at the affected region. |
| An interactive row, card or control has no hover effect or pointer cursor | Add `cursor: pointer` and a visible `--surface-hover` (`--bg-hover`) transition on hover (`@media (hover: hover) and (pointer: fine)`); keep passive non-clickable rows cursor-neutral. |

## Verify rendered changes

1. Compare the same data at matching viewport and zoom. Start with a laptop viewport and a narrow window. Check both themes, long names, realistic row counts and increased zoom. Verify there is no clipped action, overlap, accidental page-wide horizontal scroll or lost context.
2. Trace the normal and exceptional reading orders. In Dashboard, distinguish platform metrics from project history and zero from unavailable. In Commit, verify file identity and missing adapter guidance. In Users, locate the affected person and changed state. Choose equivalent assertions for other tasks.
3. Exercise relevant loading, empty, unconfigured, failed, unavailable and populated states, plus **interactive `:hover` states** on every clickable table row, card and trigger (verifying `cursor: pointer` and hover contrast in both Light and Dark themes). Keep stable content during partial failure when supported. Verify focus, keyboard access, accessible names, contrast and non-color state cues. Check motion preferences for transitions.
4. For a shared component, inspect at least one dense and one sparse consumer when available. Record screenshots or test evidence, untested states and justified deviations. Treat a mockup as a proposal until reviewed.

## Code-level review format

When auditing components or i18n alongside screenshots, emit terse `path/to/file.tsx:42 — <defect> -> <fix>` lines and cross-check copy against [anti-slop-blacklist.md](../../kb-labs-product-copy/references/anti-slop-blacklist.md).
