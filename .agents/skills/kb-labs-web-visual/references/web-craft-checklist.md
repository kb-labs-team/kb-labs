# Web Craft & Accessibility Checklist (Adapted for `sites/web`)

> Adapted from `vercel-labs/web-interface-guidelines` (commit `434b7f91`) and `anthropics/skills` (`frontend-design`). Tuned to preserve KB Labs' existing graphite + `#0c66ff` identity.

## 1. Anti-template visual checks (`frontend-design`)

Flag and remove these generic generated-page tells unless explicitly requested:
- **Identical rounded SaaS card soup** (everything chopped into equal boxes with identical soft shadows or gradient washes).
- **Accenting one random word in a headline** with a different color, italic, or gradient just for flair.
- **Tracked-out ALL-CAPS eyebrows above every section** (limit eyebrows to hero H1 and feature sections where they name the feature).
- **Numbered markers (`01 / 02 / 03`) on non-sequential items** (use numbers only for actual steps or timelines).
- **Excessive middle-dot meta strings (`A · B · C · D`)** and spaced em-dash labels (`WORD — fragment`).
- **Automatic `→` arrows appended to every link/button.**
- **Scroll fade-and-slide-up animations on every section** and noisy hover lifts on every card. Keep motion tied to user action or one deliberate hero moment.
- **Long line lengths:** keep body copy `< 80ch` (`max-width: 65ch` ideal for reading columns).

## 2. Accessibility & focus (`web-interface-guidelines`)

- `<button>` for actions, `<a>`/`<Link>` for navigation (never `<div onClick>`).
- Icon-only buttons need `aria-label`; decorative icons need `aria-hidden="true"`.
- Form inputs need clickable `<label>` or `aria-label`, proper `type`/`inputmode`, `autocomplete`, and `spellCheck={false}` for emails, URLs, tokens, and codes. Never block `onPaste`.
- Visible `:focus-visible` ring on every interactive element (never `outline: none` without replacement). Sticky `.topbar` must not cover focused anchors (`scroll-margin-top`).
- Semantic heading order (`<h1>`–`<h6>`); async updates (copied state, form feedback) use `aria-live="polite"`.
- Explicit `width` and `height` on `<img>`; `loading="lazy"` below the fold; prefer `<video autoPlay muted loop playsInline>` over heavy animated GIFs with a still fallback.

## 3. Motion, theming & typography

- Respect `prefers-reduced-motion` (disable loops and transitions cleanly).
- Animate `transform` and `opacity` only. Never `transition: all` — list properties explicitly.
- Set `color-scheme: dark` on dark theme root and explicit colors on native `<select>`.
- Use `…` instead of `...`, `font-variant-numeric: tabular-nums` for metrics/tables, and `text-wrap: balance` on display headings.
- Use `Intl.DateTimeFormat` / `Intl.NumberFormat` instead of hardcoded date/number strings.
- Wrap brand names, CLI commands, and code identifiers with `translate="no"` where helpful.
- Destructive actions require confirmation or undo; touch targets stay comfortable with `touch-action: manipulation` and `overscroll-behavior: contain` inside modals/drawers.
- Flex children that truncate need `min-w-0`; horizontal scrolling stays inside code/table containers, never widening `body` at `390px`.

## 4. Terse review output format

When auditing `sites/web/` files, report issues grouped by file in clickable `file:line` form:

```text
## sites/web/apps/web/components/Hero.tsx

Hero.tsx:42 - icon button missing aria-label
Hero.tsx:55 - transition: all → list transform, opacity
Hero.tsx:68 - eyebrow duplicates H1 (drop eyebrow)

## sites/web/apps/web/components/InstallTabs.tsx

✓ pass
```
