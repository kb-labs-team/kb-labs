# Motion & Keyboard Standards (Hybrid System)

KB Labs Studio uses a **hybrid motion system**: Linear/Raycast instrument precision (`80–200ms`, zero route transitions, crisp tactile press feedback, no card bounce) paired with soft Apple curves on switches, segmented thumbs, and mobile sheets.

All base motion and keyboard behavior lives inside `@kb-labs/studio-ui-core`, `@kb-labs/studio-hooks`, and `@kb-labs/studio-ui-kit` (re-exported to plugins through `@kb-labs/sdk/studio`).

---

## 1. Motion Tokens

Defined in `studio/ui-core/src/tokens/motion.ts` and `studio/app/src/styles/variables.css`:

| Token | Value | Purpose |
| --- | --- | --- |
| `--motion-instant` | `80ms` | `:active` press scale, micro tactile response |
| `--motion-fast` | `140ms` | `:hover`, color/border/bg, copy→check swap, menus/tooltips |
| `--motion-normal` | `200ms` | Modals, `⌘K`, switch/segmented spring thumb, sidebar collapse |
| `--motion-slow` | `280ms` | `UIDrawer`, mobile bottom-sheet detents |
| `--ease-out` | `cubic-bezier(0.16, 1, 0.3, 1)` | Default entrance & hover curve (fast start, silky settle) |
| `--ease-in` | `cubic-bezier(0.4, 0, 1, 1)` | Exit / close curve (shorter than entrance) |
| `--ease-standard` | `cubic-bezier(0.2, 0, 0, 1)` | Symmetric state shifts |
| `--ease-spring` | `cubic-bezier(0.22, 1.12, 0.36, 1)` | Tactile button press, `UISwitch`, `UISegmented`, `UICopyButton` pop |
| `--ease-sheet` | `cubic-bezier(0.32, 0.72, 0, 1)` | Mobile bottom-sheet & drawer glides |

**Reduced motion:** `variables.css` zeroes `--motion-instant/fast/normal/slow` under `@media (prefers-reduced-motion: reduce)`. Always pair custom keyframes with `@media (prefers-reduced-motion: reduce) { animation: none; transition: none; transform: none; }`.

**Rules:**
- **GPU-only:** animate only `transform` and `opacity` (plus cheap `color` / `background-color` / `border-color` transitions).
- **No `transition: all`:** declare explicit properties (for example `transition: background-color var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out)`).
- **No AntD wave:** `ConfigProvider` runs with `wave={{ disabled: true }}`. Never re-enable ripple rings.
- **No route transitions:** navigating between pages stays instant (`0ms`).
- **No card bounce:** hoverable cards/rows never use `translateY(-2px)`.
- **Hover guard:** gate desktop `:hover` styles with `@media (hover: hover) and (pointer: fine)` to prevent sticky hover on touch devices.

---

## 2. Interactive State Matrix

| Element | Hover (`pointer: fine`) | Active (Press) | Focus (`:focus-visible`) | Selected / Current |
| --- | --- | --- | --- | --- |
| Primary / Default / Danger `UIButton` | Subtle bg/border shift (`--motion-fast --ease-out`) | `transform: scale(0.98)` (`--motion-instant --ease-spring`) | `2px solid var(--link)`, offset `2px` | — |
| Icon-only `UIButton` / rail icon | `var(--bg-hover)` + icon `text-primary` | `transform: scale(0.95)` + `var(--bg-tertiary)` | `2px solid var(--link)`, offset `2px` | `var(--bg-tertiary)` + `text-primary` |
| Text / Link `UIButton` | `var(--bg-hover)` | `var(--bg-tertiary)` (theme-aware) | `2px solid var(--link)`, offset `2px` | — |
| Hoverable `UICard` / `UITable` row | Subtle border/bg (`--motion-fast --ease-out`) | `var(--bg-tertiary)` | `2px solid var(--link)`, offset `2px` | `var(--accent-subtle)` |
| `UICopyButton` | `var(--bg-hover)` | `scale(0.95)` | `2px solid var(--link)`, offset `2px` | `CheckOutlined` pop (`copyPop`) + `var(--success)` |
| `UISwitch` / `UISegmented` | Subtle contrast shift | Thumb follows `--ease-spring` | `2px solid var(--link)`, offset `2px` | Elevated thumb pill |
| `UITooltip` | `mouseEnterDelay: 0.3s` (no flicker) | — | Visible on keyboard focus when `trigger={['hover', 'focus']}` | — |

---

## 3. Keyboard & Focus Standards

Every plugin page imports turnkey keyboard helpers directly from `@kb-labs/sdk/studio`:

1. **`<UIKbd keys="mod+shift+k" size="sm" />`** — standardized hairline keycap rendering. Automatically formats `mod` as `⌘` on macOS/iOS and `Ctrl` on Windows/Linux, `shift` → `⇧`, `alt` → `⌥`, `enter` → `↵`, `esc` → `Esc`.
2. **`useKeyboardList({ count, loop, vimKeys, onSelect, onEscape })`** — roving-focus / active-index navigation for feeds, lists, and tables (`ArrowDown`/`ArrowUp`, optional `J`/`K`, `Home`, `End`, `Enter`/`Space`, `Escape`). Automatically ignores editable inputs (`INPUT`, `TEXTAREA`, `SELECT`, `contentEditable`).
3. **`useScopedHotkey(combo, handler, options)`** — plugin-safe, EN/RU layout-independent (`event.code`) hotkey hook.
   - Ignores editable elements unless `allowInInput: true`.
   - Respects `event.defaultPrevented` and calls `event.preventDefault()` by default so Studio's shell Tier A/B shortcuts yield cleanly.
   - Use `formatKeyCombo(combo)` when displaying the active shortcut inside `<UIKbd>`.

### Focus & Escape checklist
- **Never** remove browser outlines without providing a visible `:focus-visible` ring (`2px solid var(--link)`).
- Every interactive icon-only control must carry an explicit `aria-label`.
- Every modal, drawer, popover, or expanded menu closes on `Escape` and leaves focus cleanly on its trigger or active page.
- Single-key / `G + <key>` shell shortcuts pause automatically inside plugin pages (`[data-kb-plugin-surface="true"]`), so plugins own their single-key bindings without conflicts.
