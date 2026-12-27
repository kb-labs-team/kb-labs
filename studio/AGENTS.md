# `studio/` — Studio Host, UI Kit & Native Shell (`L6`)

Extends root [AGENTS.md](../AGENTS.md). See [code-anatomy-and-readability.md](../docs/standards/code-anatomy-and-readability.md) and [architecture-layers-and-dependencies.md](../docs/standards/architecture-layers-and-dependencies.md).

## Hard Rules

- **Internal sub-DAG:** `ui-core` → `ui-kit` → `{ event-bus, hooks }` → `{ data-client, federation, plugin-tools, devtools }` → `app` / `native`.
- **UI-Kit-First:** Reuse `@kb-labs/studio-ui-kit` primitives from `studio/ui-kit/src/catalog.generated.ts` rather than raw HTML form controls or direct `antd` imports outside `studio/ui-kit/`.
- **Strict i18n (zero `ru ?` hacks):** Never write inline `ru ? '...' : '...'` or `locale === 'ru' ? '...' : '...'` with user-facing Cyrillic text. Use `useLocale().t('<ns>.<key>', params, '<English fallback>')` backed by paired `studio/app/src/i18n/locales/{en,ru}/<ns>.json`.
- **Error catalog parity:** Whenever a new `KB_*` error code is added to `core/platform/src/error-envelope/errors.catalog.json`, add its Russian translation with matching `{placeholders}` (and `hintWithoutCorrelationId` when required) to `studio/app/src/i18n/locales/ru/errors.json`.
- **Browser safety:** Zero Node builtins in browser bundles; zero hardcoded secrets or direct backend filesystem assumptions.

## Testing

- Test loading, empty, redacted, error, retry, and form-validation UI states in Vitest + React Testing Library (`// case: S-###.n` directly above each `it(...)`).
- Run `pnpm --filter @kb-labs/studio-app exec vitest run src/i18n/__tests__/locales-parity.test.ts` and `node scripts/checks/check-no-hardcoded-i18n.mjs` on every UI/i18n change.
- For E2E flows in `e2e/studio/`, never use `page.route()`, `routeWebSocket()`, `window.EventSource =`, or `page.evaluate(fetch)` mutation bypasses.
