# Code Anatomy, Readability, UI Kit & i18n Standards

This standard defines where every artifact belongs inside a KB Labs package, how errors and configuration are expressed, and the UI-Kit-First and localization invariants enforced on Studio and plugin UI code.

## 1. Micro-Anatomy (Where Every Line Goes)

| Artifact | Canonical Location | Rule |
|---|---|---|
| **Schemas & Types (`zod`-first)** | `src/contracts/{entity}.schema.ts` | Define one `zod` schema and derive `export type Entity = z.infer<typeof EntitySchema>`. Do not duplicate manual `interface` declarations beside the schema or dump shared types into `cli/` or `rest/` folders. |
| **Constants** | Top of file (1 consumer) or `src/contracts/{constants,routes}.ts` (2+ files) | Suffix units explicitly (`*_MS`, `*_BYTES`, `*_MAX_ENTRIES`, `*_MINUTES`). Declare closed status enums with `as const`. |
| **Configuration & Defaults** | `src/contracts/config.ts` (`zod` with `.default()`) | Read plugin config via `useConfig<T>()`. Do not scatter raw `process.env.X ?? 'fallback'` across handlers. |
| **Errors** | Plugins: `src/contracts/errors.ts` (`<PLUGIN>_*`). Services: `errors.catalog.json` (`KB_<SERVICE>_*`) | Plugins never invent or override `KB_*` error codes. Service errors use English wire messages and structured `ErrorEnvelope` details (`ADR-0049`). |
| **Helpers / Pure Logic** | Private function in owning file (1 consumer) or `src/core/{capability}.ts` + test (2+ files) | Do not introduce new grab-bag filenames (`utils.ts`, `helpers.ts`, `common.ts`, `misc.ts`). Name files by capability (e.g. `path-containment.ts`, `oauth-state.ts`). |
| **Handlers (`cli/`, `rest/`, `jobs/`)** | `src/cli/commands/`, `src/rest/handlers/`, `src/jobs/`, `api/src/routes/` | Keep handlers thin: `parse(schema) -> single core call -> format`. Avoid business logic, raw SQL, or multi-step orchestration inside route/CLI shells. |
| **Studio UI (`src/studio/` or `studio/app/src/modules/`)** | `pages/{name}-page.tsx`, `components/{DomainNoun}.tsx` + `.module.css`, `hooks/use-{name}.ts` | Keep pages readable and modular. Put all user-facing strings in locale JSON dictionaries. |

## 2. Type Safety & Readability Guardrails

- No `as any`, `@ts-ignore`, `@ts-expect-error`, or silent `eslint-disable` comments to mask defects.
- No hand-rolled test doubles (`as unknown as ILogger`, `as unknown as ICache`); reuse `NoOpLogger`, `InMemoryCache`, `@kb-labs/shared-testing`, `@kb-labs/shared-testing-platform`, or `@kb-labs/sdk/testing`.
- Prefer early returns, explicit error envelopes, and deterministic cancellation/disposal over deep nesting or swallowed `catch {}` blocks.

## 3. UI-Kit-First Rule

- Build Studio host pages, plugin pages, and service-owned Studio remotes on top of `@kb-labs/studio-ui-kit` primitives listed in `studio/ui-kit/src/catalog.generated.ts` (`UIButton`, `UIInput`, `UIInputTextArea`, `UISelect`, `UITable`, `UIModal`, `UIConfirmModal`, `UIDrawer`, `UICollapse`, `UIIcon`, etc.).
- Domain compositions built from `UI*` primitives (e.g. `ApprovalModal.tsx`, `AddProjectModal.tsx`) are encouraged; re-implementing base controls (`CustomBadge.tsx`, raw `<button>`/`<select>`/`<dialog>`, direct `antd` outside `studio/ui-kit/`) is forbidden.
- Use CSS Modules and design tokens instead of inline hardcoded colors, spacing, radii, or font sizes.

## 4. Localization (Zero Hardcoded `ru ?` / `locale === 'ru'` Hacks)

- **Forbidden in product UI code (`studio/**` and `plugins/*/src/studio/**`):**
  - `ru ? 'Русский текст' : 'English text'`
  - `locale === 'ru' ? 'Русский текст' : 'English text'`
- **Required instead:**
  - Studio shell/modules: `t('<namespace>.<key>', params, '<English fallback>')` backed by matching entries in `studio/app/src/i18n/locales/{en,ru}/<namespace>.json`.
  - Plugins: `usePluginI18n('<plugin-id>')` backed by `locales/{en,ru}.json` (`kb.plugin-i18n/1`).
  - Maintain strict 1:1 key and `{placeholder}` parity (verified by `locales-parity.test.ts` and `scripts/checks/check-no-hardcoded-i18n.mjs`).
  - Pure locale-tag formatting (`locale === 'ru' ? 'ru-RU' : 'en-US'`) and plural rule selectors (`new Intl.PluralRules(locale)`) are permitted when they contain no Cyrillic UI literals.

## 5. Companion Standards

- [architecture-layers-and-dependencies.md](./architecture-layers-and-dependencies.md)
- [protective-testing-and-zero-mock-e2e.md](./protective-testing-and-zero-mock-e2e.md)
