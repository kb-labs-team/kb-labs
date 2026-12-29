# Product UX/UI Review Report Template

## Severity Calibration

- **P0 — Critical (Product, IA, or Semantic Truth):** Misleads the user (e.g. green errors, hidden scope on project data), blocks/dead-ends a task, flashes false empty state, wastes major layout structure (e.g. empty/1-item 224px column), or stems from a shared UI Kit bug affecting many screens.
- **P1 — High Impact (UX Flow, Affordances, Parity, or Visual System Drift):** Missing `:hover` visual feedback or `cursor: pointer` on interactive elements (such as clickable table rows opening a card/drawer, list items, cards, or triggers), heavy above-the-fold chrome tax, raw component-library styling breaking brand identity, tablet squeezing, desktop copy on mobile, clipped badges, mixed languages, or broken terminology parity.
- **P2 — Polish & Micro-Craft:** Barcode chart axes, inconsistent numeric units, orphan separators, redundant status tags inside grouped lists, low-contrast secondary controls, or small icon mismatches.

---

## Report Structure

```markdown
# <Product / Surface> — Product UX/UI Review

## Executive Verdict
- **Overall:** X.X / 10 (Target Linear/Vercel bar: 9.0–9.5 / 10)
- **Sub-scores:**
  - Desktop IA & Shell: X.X / 10
  - Mobile Shell & Dark Mode: X.X / 10
  - Core Services & Plugins Craft: X.X / 10
- **1-paragraph summary:** What already feels premium, what breaks trust or craft most loudly, and the highest-leverage fix order.

## Evidence Matrix
| Viewport / Context | Theme | Routes / Screens Checked | Notes |
| --- | --- | --- | --- |
| Desktop `1440×900` | Light / Dark | ... | ... |
| Tablet `834–1024px` | Light / Dark | ... | ... |
| Mobile `390×844` / Native | Light / Dark | ... | ... |

## P0 — Critical Product, IA & Semantic Truth
For each finding:
- **Type:** Observed Defect | Design Proposal
- **Where:** Screen(s) & viewport(s)
- **Impact:** What decision or task it breaks
- **Smallest Fix:** Concrete shell / kit / screen change

## P1 — High-Impact UX, Cross-Viewport & Visual System Drift
Same compact structure: Type, Where, Impact, Smallest Fix.

## P2 — Micro-Craft & Data Visualization
| Screen | Element | Issue | Fix to Linear / Vercel Bar |
| --- | --- | --- | --- |

## What Works Well (Do Not Regress)
- Concrete strengths worth protecting during refactors.

## Untested States & Gaps
- Explicitly list themes, states, zoom levels, or keyboard flows not yet verified visually.

## Prioritized Execution Waves
1. **Wave 1 — Shell & UI Kit Architecture (max leverage):** ...
2. **Wave 2 — State Honesty, Flows & Copy/i18n:** ...
3. **Wave 3 — Micro-Craft & Data Visualization:** ...
```
