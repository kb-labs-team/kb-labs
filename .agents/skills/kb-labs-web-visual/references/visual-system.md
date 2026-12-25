# KB Labs Website Visual System (`sites/web`)

Grounded in [globals.css](../../../../sites/web/apps/web/app/globals.css). Reuse these tokens directly before adding any new CSS variable.

## Core tokens

| Token | Light | Dark | Role |
| --- | --- | --- | --- |
| `--bg` | `#f4f5f7` | `#09090b` | Page canvas (dark adds subtle `24px` dot grid) |
| `--surface` | `#ffffff` | `#0f1014` | Cards, sticky header, elevated blocks |
| `--text` | `#0f1115` | `#e6eaf4` | Primary headings, body, solid inverse button background |
| `--muted` | `#5c616d` | `#8090a6` | Secondary copy, eyebrows, inactive nav links |
| `--line` | `#d9dde6` | `#1e2535` | Default `1px` hairline border and row divider |
| `--line-strong` | `#c4cad8` | `#2c3650` | Secondary button borders, stronger separators |
| `--accent` | `#0c66ff` | `#3a82f6` | Links, active markers, focused proof highlights (use sparingly) |
| `--container` | `1140px` | `1140px` | Max content width (`width: min(100% - 2.4rem, var(--container))`) |
| `--nav-height` | `74px` | `74px` | Sticky topbar height & scroll margin anchor |

## Section patterns

| Section | Recommended layout | What sits beside copy |
| --- | --- | --- |
| **Hero** | Headline + 2-line concrete promise + 1 solid CTA (`Install` / `Download`) + 1 ghost link (`Try demo` / `GitHub`) | Real Studio screenshot, short MP4 loop, or clean interactive approve preview |
| **Proof / Code / Diff** | Two-column split (text left, monospace panel right; stacks on mobile) | Exact `+1 / -1` config diff, `kb.plugin/3` permission block, or terminal snippet |
| **Role / Outcome tabs** | Compact underline/segmented tabs switching one surface | Single real example per role (`Developer`, `PM`, `Designer`, `CTO`) |
| **Comparison table** | Hairline-ruled table (`1px solid var(--line)` rows, zero colored checkmarks circus) | Plain factual differences + *"When you don't need KB Labs"* note underneath |
| **Install** | Platform tabs (`macOS App`, `Terminal`, `Server / CI`) | One copyable command or direct `.dmg` CTA + concise requirement line |
| **FAQ** | Single-column accordion separated by hairlines | Short direct answers (2–4 sentences max) |

## Responsive & localization checks

- Test `1440×900` (desktop), `1024×768` (tablet), and `390×844` (mobile) in both Light and Dark modes.
- Keep `nav-btn`, tabs, and badges intrinsically sized so RU text never truncates with ellipsis or pushes adjacent controls out of the row.
- Ensure sticky `.topbar` backdrop blur keeps enough opacity (`color-mix(in oklab, var(--surface) 88%, transparent)`) that scrolled headlines do not hurt nav legibility.
- Check code blocks and comparison tables scroll horizontally inside their own container on `390px` instead of widening the page body.
