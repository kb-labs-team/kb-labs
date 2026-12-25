---
name: kb-labs-web-visual
description: Design, refine, or review the visual layout, typography, contrast, responsive rhythm, and product proof blocks of the KB Labs public website and docs (sites/web). Use when editing sites/web components, CSS, landing sections, or auditing rendered web pages.
---

# KB Labs website visual design

Keep the site calm, graphite, and proof-heavy. It should read as an engineering product built by people who care about spacing and legible code, not a generated SaaS template.

Combines KB Labs' existing `globals.css` tokens with adapted rules from `anthropics/skills` (`frontend-design`) and `vercel-labs/web-interface-guidelines` (`434b7f91`). Zero external fetches needed.

Pair with [kb-labs-product-copy](../kb-labs-product-copy/SKILL.md) for text. For Studio UI (`studio/` and plugin pages), use [kb-labs-studio-visual](../kb-labs-studio-visual/SKILL.md).

## References

- [visual-system.md](references/visual-system.md) — exact `sites/web/apps/web/app/globals.css` tokens, section layouts, and RU expansion checks.
- [web-craft-checklist.md](references/web-craft-checklist.md) — anti-template visual tells plus Vercel accessibility, focus, typography, motion, forms, and responsive audit rules (`file:line` review format).

## Core rules

1. **Preserve the KB Labs graphite identity.** Reuse `--bg`, `--surface`, `--text`, `--muted`, `--line`, `--line-strong`, and `--accent` (`#0c66ff` / `#3a82f6`). Never introduce purple/neon gradients, glowing blobs, or parallel color systems.
2. **Real proof next to every claim.** Pair copy with a real `git diff`, a `kb.plugin/3` permission block, a Studio screenshot/MP4 loop, or a copyable command.
3. **One primary action per section.** Max 1 solid inverse button and at most 1 quiet ghost secondary.
4. **Spend boldness in one place.** Keep chrome quiet; cut decorative eyebrows, random `01/02/03` numbering on non-sequences, card-in-card nesting, and scattershot scroll animations.
5. **Budget for Russian copy.** Intrinsic widths on buttons, tabs, badges, and nav links (+25–35% width vs. EN).
6. **Verify rendered pixels.** Inspect Light and Dark themes across `1440×900`, `1024×768`, and `390×844` — never judge from CSS alone.
