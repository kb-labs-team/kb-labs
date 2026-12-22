# Plugin Authoring Standard (`@kb-labs/sdk/studio`)

Use this reference whenever building or migrating a KB Labs Studio plugin page so every plugin ships with Linear/Vercel visual craft, responsive mobile support, light/dark themes, and hotkey safety out of the box — importing **only** from `@kb-labs/sdk/studio` (never `antd`, `@ant-design/icons`, or Studio internals).

---

## 1. Canonical Page Anatomy

- Wrap every page in `<UIPage>` (`width`: `'narrow' | 'default' | 'wide' | 'full'`).
- Render `<UIPageHeader>` with **Sentence case** title (e.g. `Release history`, `API tokens`), a 1-line subtitle, at most 1 primary + 1–2 secondary actions, and optional `tabs`.
- Never place a local `← Back` button inside the page body — call `useShellBack({ to, label })` so the shared top bar renders back navigation.
- Do **not** wrap plugin pages in nested `<UICard>` frames or double underline tabs (use `<UISegmented>` for sub-tabs inside a `UIPageHeader` tab).

```tsx
import {
  UIPage, UIPageHeader, UITabs, UISegmented,
  useShellBack, useData,
} from '@kb-labs/sdk/studio';

export default function MyPluginPage() {
  useShellBack({ to: '/p/my-plugin', label: 'Back to overview' });
  return (
    <UIPage>
      <UIPageHeader
        title="My plugin"
        description="Concise one-line description of what this page does."
        tabs={<UITabs syncUrl="search" items={[/* ... */]} />}
      />
    </UIPage>
  );
}
```

---

## 2. Ready-Made Charts (`UIChartCard` + Chart Primitives)

Use `<UIChartCard>` to wrap `<UIAreaChart>`, `<UILineChart>`, `<UIBarChart>`, `<UIColumnChart>`, `<UIPieChart>`, or `<UIStatisticsChart>`. Always read series colors from `useChartColors()` (never hardcoded hex colors).

```tsx
import { UIChartCard, UIAreaChart, useChartColors } from '@kb-labs/sdk/studio';

const palette = useChartColors();
<UIChartCard
  title="Request volume"
  subtitle="Last 24 hours"
  range={range}
  rangeOptions={[{ label: '1h', value: '1h' }, { label: '24h', value: '24h' }]}
  onRangeChange={setRange}
  loading={isLoading}
  empty={!data?.length}
  footer="Source: gateway telemetry"
>
  <UIAreaChart data={data} xField="time" yField="value" color={palette.getColor(0)} />
</UIChartCard>
```

---

## 3. Forms & Destructive Confirmations

- Always compose form inputs with `<UIField label="..." htmlFor="..." hint="..." error="..." required>` so spacing, labels, hints, and `role="alert"` errors stay identical across plugins.
- Never use raw HTML `<select>` — use `<UISelect>`.
- Always guard destructive actions (`Remove`, `Revoke`, `Disable`, `Delete`) with `<UIConfirmModal danger ... />`.

```tsx
import { UIField, UIInput, UISelect, UIConfirmModal, UIButton } from '@kb-labs/sdk/studio';

<UIField label="Token name" htmlFor="token-name" hint="Shown in audit logs." required>
  <UIInput id="token-name" value={name} onChange={setName} />
</UIField>

<UIConfirmModal
  open={confirmOpen}
  title="Revoke token?"
  description="Clients using this token will immediately lose access."
  confirmLabel="Revoke"
  danger
  loading={pending}
  onCancel={() => setConfirmOpen(false)}
  onConfirm={handleRevoke}
/>
```

---

## 4. Responsive Tables (`UITable` + `mobileCardRender`)

Every `<UITable>` rendered on a page should set `scroll={{ x: 'max-content' }}` **and** provide `mobileCardRender` so phones (`390×844`) display a native inset grouped list instead of a cramped horizontal scroller.

- Keep desktop cells to **at most 2 lines** (primary identity + muted secondary metadata).
- Never dump full UUIDs/SHAs on the scan line — show `formatShortSha(id)` or `#${id.slice(-8)}` with `title={id}`.
- Right-align numeric columns and apply `tabular-nums`.

---

## 5. Shared Formatters & `<UITimestamp />`

Stop writing ad-hoc `formatDate`, `formatDuration`, `formatBytes`, or `formatRelativeTime` helpers. Import directly from `@kb-labs/sdk/studio`:

- `<UITimestamp value={iso} mode="relative" | "compact" | "datetime" timeZone="UTC" />` (renders `<time dateTime=...>` with full tooltip and `tabular-nums`).
- `formatRelativeTime(input)` → `Just now`, `5m ago`, `2h ago`, `3d ago`
- `formatCompactDateTime(input, timeZone?)` → `Dec 22, 09:26`
- `formatDuration(ms)` → `420ms`, `18s`, `2m 14s`, `1h 05m`
- `formatBytes(bytes)` → `0 B`, `194.58 KB`, `5 MB`
- `formatShortSha(sha, length = 7)` → `abcdef1`
- `formatNumber(value)` → locale-grouped count (`12,345`)
- `formatPercent(value, { digits?, isRatio? })` → `42.5%`
- `formatMs(ms, { compact? })` → `12.4ms`, `420ms`, `30s` (or `30,000 ms` when `compact: false`)
- `formatErrorMessage(error, fallback?)` → safe user-facing string including `.hint`

---

## 5b. Composite Display & Toolbar Primitives

- **`<UIMetricStrip metrics={...} />`**: compact KPI strip with hairline dividers on desktop and a 2-col grid on mobile.
- **`<UIKeyValueList items={...} columns={...} layout="vertical" | "horizontal" />`**: standardized metadata `<dl>` grid for Details cards and side rails (supports `mono` + inline `copyText`).
- **`<UICodeBlock code="..." title="..." language="..." />`**: monospace code/log viewer with header, line-wrap toggle, and built-in `UICopyButton`.
- **`<UIStatusBadge status={...} labels={...} />`**: unified runtime/lifecycle status badge (`ready` → `Running`, `reloading` → `Reloading`, etc.) that never renders a blank label for unrecognized states.
- **`<UIFilterBar ... meta="12 results" />`**: responsive filter toolbar with optional `tabular-nums` count slot.

---

## 5c. Async Mutations & Error Feedback (`useAsyncAction`)

Standardize every user-triggered mutation across Studio and plugins:
- Use `useAsyncAction(fn, { successMessage, errorMode, fallbackError, onSuccess })` for double-submit protection, loading state, and normalized error extraction.
- `errorMode: 'toast'` (default) for standalone actions (toggle, retry, delete from menu).
- `errorMode: 'inline'` for dialogs/forms where the user must see and fix the error in context.
- Guard destructive/irreversible actions with `<UIConfirmModal danger ... />` (never `<UIPopconfirm />`).

---

## 5d. Automated Enforcement (`kb-devkit check --only studio-standards`)

Run `./tools/kb-devkit/kb-devkit check --only studio-standards` to catch:
- Direct `antd` / `@ant-design/*` imports inside `plugins/*/src/studio`.
- Hardcoded hex colors outside token/theme files.
- Raw HTML `<select>` elements.
- Block `<UISpin />` loaders (use `<UISkeleton />`; keep `<UISpin size="small" />` for tiny inline indicators).
- Deprecated `<UIPopconfirm />` usage.
- Hardcoded CSS `transition` durations instead of `var(--motion-*)`.

Use an inline `studio-standards-ignore: <reason>` comment strictly for intentional exceptions (e.g. theme preview swatches, reduced-motion `0.01ms` overrides, or OS `<meta name="theme-color">`).

---

## 6. States Standard (Loading, Error, Empty)

| State | Component | Rule |
| --- | --- | --- |
| Page / card / panel loading | `<UISkeleton active lines={...} />` | Never use `<UISpin />` as a full-block loader |
| Inline button / badge activity | `<UIButton loading>` or `<UISpinIndicator size="small" />` | Compact inline feedback only |
| Error / unavailable data | `<UIErrorState layout="panel" title="..." description="..." showRetry retryText="Retry" onRetry={...} />` | Always provide retry when recoverable |
| Empty collection | `<UIEmptyState title="..." description="..." action={...} />` | Honest title + next step; never flash while loading |

---

## 7. Keyboard Shortcuts Coexistence

- Studio mounts every plugin page inside `[data-kb-plugin-surface="true"]`.
- **Tier B** shell shortcuts (`?`, `G + <key>`) are **automatically disabled** on plugin pages so plugins can bind their own single-key and sequence shortcuts freely.
- **Tier A** shell shortcuts (`⌘K`, `⌘,`, `⌘\`, `⌘[`, `⌘]`, `⌘⇧L`) use physical `event.code` (EN/RU layout-independent) and **always yield** if your handler calls `event.preventDefault()`.
- Use `event.code` (not `event.key`) in plugin hotkeys too so Russian/English layouts behave identically.
- Prefer the turnkey primitives documented in [motion & keyboard standards](motion-and-keyboard.md): `<UIKbd />`, `useKeyboardList`, and `useScopedHotkey`.
