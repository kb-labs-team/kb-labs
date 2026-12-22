# ADR-0062: Studio Internationalization and Plugin Localization Contracts

**Date:** 2026-12-22
**Status:** Proposed
**Deciders:** KB Labs Team
**Last Reviewed:** 2026-12-22
**Tags:** architecture, studio, plugins, i18n, module-federation, ux

## Context

KB Labs needs multi-language support for its human-facing Studio interface across desktop web, mobile/tablet web (responsive shell), and the Tauri v2 native desktop shell, starting with **English (`en`)** and **Russian (`ru`)**. At the same time, KB Labs must preserve strict English stability for automation, developer tooling, MCP tool schemas, server logs, and wire protocols.

The repository already contains strong foundations and several concrete constraints discovered during the `01f3c321c9` / `9a52050071` codebase review:

- **Shared singletons via Module Federation:** `studio/plugin-tools/src/index.ts` (`STUDIO_SHARED_DEPS`) already shares `react`, `react-dom`, `react-router-dom`, `antd`, `@ant-design/icons`, `@tanstack/react-query`, `zustand`, `@kb-labs/studio-hooks`, `@kb-labs/studio-event-bus`, `@kb-labs/studio-ui-kit`, `@kb-labs/studio-ui-core`, and `@kb-labs/sdk`. Notably, **`dayjs` is not in `STUDIO_SHARED_DEPS`**, so calling global `dayjs.locale()` in the host cannot reliably affect remote plugin bundles.
- **Unified Studio SDK entrypoint:** `sdk/sdk/src/studio/index.ts` (`@kb-labs/sdk/studio`) re-exports hooks, design tokens, and UI Kit primitives for plugin authors.
- **Stable navigation section IDs:** `core/plugin-contracts/src/studio-navigation.ts` defines a closed list of `STUDIO_NAVIGATION_SECTIONS` IDs (`work`, `delivery`, `insights`, `knowledge`, `integrations`, `other`) that Studio can localize independently of plugins.
- **Duplicate MF host wrappers & split plugin surfaces:**
  - `studio/federation/src/page-container.tsx` wraps each remote page in a second Ant Design `<ConfigProvider theme={themeConfig}>` and a second `<EventBusProvider>`, duplicating host singletons.
  - `studio/app/src/components/plugin-context-panel.tsx` renders plugin context panels outside `PageContextProvider` (where `usePageContext()` throws).
  - `StudioAttentionModule` (`core/plugin-contracts/src/studio.ts`) is a non-React subscription (`subscribe({ projectId }, publish)`) emitting plain `label: string`.
  - `usePluginAttention` in `plugin-context-panel.tsx` keys subscriptions with `JSON.stringify([projectId, identityScope, plugins])`, so mutating translated strings inside `StudioRegistryV2` would tear down and recreate live attention subscriptions.
- **Provider order & settings duplication:** In `studio/app/src/App.tsx`, `KBConfigProvider` sits above `SettingsProvider`, and theme state is stored in two separate `localStorage` keys (`studio-ui-theme` and `kb-studio-settings`). Furthermore, `SettingsProvider` (`studio/app/src/providers/settings-provider.tsx`) rebuilds `appearance` on load/import, so any new preference field must be explicitly merged and preserved.
- **System-locale formatters & hardcoded UI Kit strings:** `studio/ui-kit/src/utils/formatters.ts` constructs `new Intl.NumberFormat(undefined)` at module scope and caches `Intl.DateTimeFormat(undefined, ...)` keyed only by `timeZone` (ignoring locale), while `formatRelativeTime`, `UIStatusBadge`, `UIFilterBar`, `UIConfirmModal`, `UITimestamp`, `UICopyButton`, `UICommandPalette`, `UIErrorState`, and `UIActionOverflow` contain hardcoded English defaults. `studio/app/src/utils/format-date.ts` and `studio/app/src/utils/plugin-navigation.ts` (`localeCompare`) also use ambient locale.
- **Mobile responsive density:** `studio/app/src/components/ui/kb-mobile-shell.module.css` uses a 5-column bottom tab bar at `390×844` (`S-395`), where Russian/German labels (25–40% longer than English) clip unless concise short labels are provided.
- **Native Tauri trust boundary:** `studio/native/src-tauri/src/lib.rs` injects `window.__KB_HOST__` (`StudioHostBridge`), desktop menu strings live in Rust (e.g., `studio/native/src-tauri/src/platform/macos.rs`), `studio/native/launcher/index.html` is a separate pre-Studio document, and iOS has no native desktop menu.
- **Gateway auth & multi-project routing:** Public bypasses for `/plugins/.../widgets/...` in `services/gateway/app/src/auth/middleware.ts` must not be broadened to translation files. Multi-project isolation routes REST calls through `/api/v1/projects/{projectId}/rest/...` (`services/rest-api/app/src/routes/plugins.ts`, `shared/http/src/plugin-registry-routes.ts`).
- **Agent language behavior:** `plugins/agents` already instructs `"Match the user's language."` (`system-prompt-builder.ts`, `plan-generator.ts`, `plan-mode-handler.ts`). Injecting `uiLocale` directly into prompts would override English prompts written inside a Russian Studio.
- **ADR-0049 error catalog audit (measured on `9a52050071`):**
  - Total codes in `core/platform/src/error-envelope/errors.catalog.json`: **306** (`0` deprecated; `84` declare `structuredDetailFields`).
  - By area: `runtime` (105), `install` (52), `plugin` (50), `host` (21), `release` (19), `auth` (17), `config` (16), `project` (16), `update` (8), `toolchain` (2).
  - **159 codes (52.0%)** have **zero placeholders** — fully translatable from `code` alone.
  - **140 codes (45.8%)** reference only `details` placeholders (top keys: `path` 21, `package` 18, `scope` 12, `plugin` 11, `nextCommand` 8, `gatewayUrl` 6, `expected` 5, `task` 5, `reason` 5, `projectId` 5) — translatable once Studio preserves full `ErrorEnvelope.details`, provided producers send them in `details` rather than `templateValues`-only.
  - **7 codes (2.3%)** declare `runtimeTemplateParameters`:
    - **4 codes** declare optional `{correlationId}` and provide `hintWithoutCorrelationId` (`KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE`, `KB_RUNTIME_TIMEOUT`, `KB_RUNTIME_UNEXPECTED`, `KB_PLUGIN_COMMAND_FAILED`) — translatable because `correlationId` is serialized on the wire `ErrorEnvelope`.
    - **3 codes** declare non-wire runtime parameters (`KB_RUNTIME_COMMAND_FAILED` and `KB_RUNTIME_UNKNOWN_COMMAND` with `{binary}`; `KB_MARKETPLACE_INSTALL_FAILED` with `{sourceName}`). Those values are not serialized separately on the wire today.
  - Currently, `studio/data-client/src/client/error-mapper.ts` and `studio/federation/src/error-contract.ts` drop `details`, `actions`, and `diagnostics` from incoming envelopes (which also affects `S-203.5`).
- **Official Marketplace pool:** Per the `2026-12-22` product decision in [decisions.md](../product/decisions.md), the official product plugin pool consists of **8 plugins**: `@kb-labs/mind`, `@kb-labs/agents`, `@kb-labs/review`, `@kb-labs/commit`, `@kb-labs/release`, `@kb-labs/ops`, `@kb-labs/analytics`, and `@kb-labs/viewer`.

## Decision

### Architectural Invariants

1. **Canonical data remains locale-independent.** Identifiers, routes, configuration keys, all 6 CLIs (`kb`, `kb-create`, `kb-dev`, `kb-devkit`, `kb-deploy`, `kb-monitor`/`kb-env`), `--help`, `--json`, MCP tool schemas/descriptions, REST/Gateway wire protocols, server logs, and wire `ErrorEnvelope.message`/`hint` remain English.
2. **English is the universal fallback.** Missing translations degrade per-key and per-field to English without crashing or surfacing placeholder tokens.
3. **Locale is pure presentation state.** `StudioRegistryV2` stays locale-independent. Switching language never restarts Module Federation, never remounts pages or forms (`key={locale}` on page/MF trees is forbidden), and never recreates attention subscriptions.
4. **Translations are declarative, scoped, and versioned.** Dictionary files use JSON (`schema: "kb.plugin-i18n/1"`) with ICU MessageFormat — no executable JavaScript and no raw HTML. Resources are versioned by a content digest (`revision`), not by `remoteEntry.js` `mtime`.
5. **Strict namespace ownership.** Plugin dictionaries can only localize their own namespace (`manifest`, `ui`, and plugin-owned error codes). They can never override platform UI strings or `KB_*` error codes.
6. **Error localization preserves ADR-0049 diagnostic semantics.** This ADR explicitly amends [ADR-0049](./0049-unified-error-envelope-and-catalog.md)'s "same English text in terminal, Studio and CI" rule **solely for human-facing Studio UI rendering**. Terminal output, `--json`, MCP, REST/Gateway wire payloads, and logs remain English. Localized Studio rendering always preserves `code`, `correlationId`, and safe diagnostics.
7. **Project isolation and artifact integrity.** Translation resources are delivered via authenticated, project-scoped Gateway routes (`/api/v1/projects/{projectId}/rest/...`), never through the public `/widgets/*` auth bypass, and enforce lexical containment plus `realpath` symlink guards. Bundled dictionaries inherit tarball integrity and Ed25519 signature verification without modifying `marketplace.lock`.
8. **Missing or invalid translations never break normal operation.** Missing files, malformed JSON, invalid ICU syntax, or missing interpolation parameters fall back independently per field (`message`, `hint`, UI key) to English.
9. **Agent response language is independent of UI locale.** `agentLanguage` (`'auto' | 'ui' | 'en' | 'ru'`, default `'auto'`) is separate from `uiLocale` so a Russian Studio shell does not override an English prompt.
10. **Zero breaking changes for existing plugins.** Plugins without `i18n` continue to work without warnings and without noisy "unsupported language" page banners. Honest language badges live in Marketplace and Settings only.

---

### Supported Locales and Settings UI

- Single canonical registry:
  ```ts
  export const SUPPORTED_STUDIO_LOCALES = ['en', 'ru'] as const;
  export type SupportedStudioLocale = (typeof SUPPORTED_STUDIO_LOCALES)[number];
  export type LocalePreference = 'system' | SupportedStudioLocale;
  ```
- Resolution order: explicit preference (`'en' | 'ru'`) → normalized browser/host locale (`navigator.language` or `hostBridge.locale`) → `'en'`.
- Persistence: stored under `UserSettings.appearance.locale` in `studio/app/src/providers/settings-provider.tsx` (default `'system'`). Explicitly validated and preserved on load, update, export, import, and reset.
- UI placement: **Settings → Appearance** (`studio/app/src/modules/settings/components/appearance-settings.tsx`), directly below `Theme`, rendered with endonyms so users can always recognize their language:
  - Automatic (system)
  - `English`
  - `Русский`

---

### Provider Hierarchy and Module Federation Refactor

Lift `SettingsProvider` to the top of `studio/app/src/App.tsx` and eliminate duplicate MF host wrappers:

```tsx
<SettingsProvider>        {/* single owner of appearance.theme + appearance.locale */}
  <LocaleProvider>        {/* resolves system -> en|ru, sets <html lang dir>, loads Studio dictionaries, syncs Tauri bridge */}
    <KBConfigProvider>    {/* SINGLE AntD ConfigProvider(theme, locale) + UIKitLocaleProvider */}
      <AuthProvider>      {/* Login, bootstrap, Gateway-unreachable are localized pre-auth */}
        <QueryClientProvider>
          <ProjectContextProvider>
            <EventBusProvider>
              <RouterProvider router={router} />
            </EventBusProvider>
          </ProjectContextProvider>
        </QueryClientProvider>
      </AuthProvider>
    </KBConfigProvider>
  </LocaleProvider>
</SettingsProvider>
```

Refactoring in `studio/federation`:
- Remove the duplicate `<ConfigProvider theme={themeConfig}>` and `<EventBusProvider>` from `PageContainer` (`studio/federation/src/page-container.tsx`). Remote MF modules inherit the single host `ConfigProvider`, `UIKitLocaleProvider`, `LocaleContext`, and `EventBus` transparently.
- Introduce `PluginScopeProvider` carrying `{ pluginId, pluginVersion, projectId, i18n }` and a shared host wrapper used by **both** `PageContainer` and `PluginContextPanel` (moving panel loading mechanics from `studio/app/src/components/plugin-context-panel.tsx` into `studio/federation`). `PageContextProvider` retains only page-specific fields (`pageId`, `config`, `permissions`).
- Add `locale-loader.ts` alongside `widget-loader.ts` with in-flight deduplication and cache key:
  ```ts
  [serverOrigin, identityScope, projectId, pluginId, translationRevision, locale]
  ```
- Extend `StudioAttention` (`core/plugin-contracts/src/studio.ts`) with an optional declarative payload so attention indicators re-format live on locale changes without tearing down subscriptions:
  ```ts
  export interface LocalizedText {
    key: string;
    params?: Readonly<Record<string, string | number>>;
    fallback: string;
  }

  export interface StudioAttention {
    label: string;
    localized?: LocalizedText;
  }
  ```

---

### Plugin Manifest and Dictionary Contract

Keep `ManifestV3` (`core/plugin-contracts/src/manifest.ts`) fully backward-compatible — all existing string fields remain plain English fallback strings. Add one minimal optional declaration (omitting `defaultLocale` and `dir` in v1):

```ts
export interface PluginI18nManifest {
  /** Canonical BCP 47 locale tags bundled in dist/locales/<locale>.json. */
  locales: readonly string[];
}
```

- Dictionary path is fixed to `dist/locales/<locale>.json`.
- English fallback is fixed; plugins that define `ui` translation keys must ship `dist/locales/en.json` as the canonical key source.
- Copyable `kb.plugin-i18n/1` dictionary example:

```json
{
  "schema": "kb.plugin-i18n/1",
  "locale": "ru",
  "manifest": {
    "display": {
      "name": "Ops Monitor",
      "description": "Мониторинг VPS, Docker-контейнеров, бэкапов S3 и TLS."
    },
    "pages": {
      "ops.overview": {
        "title": "Обзор инфраструктуры"
      }
    },
    "menus": {
      "ops.main": {
        "label": "Мониторинг",
        "shortLabel": "Ops"
      }
    }
  },
  "ui": {
    "containers.count": "{count, plural, one {# контейнер} few {# контейнера} many {# контейнеров} other {# контейнера}}",
    "empty.noHosts": "Хосты не настроены"
  },
  "errors": {
    "OPS_SSH_UNREACHABLE": {
      "message": "Не удалось подключиться к хосту {host}.",
      "hint": "Проверьте SSH-ключ и доступность порта {port}."
    }
  }
}
```

Constraints enforced by validator and runtime:
- Keys in `manifest` address stable IDs (`pages.<pageId>`, `menus.<menuId>`), never array indices.
- Allowlisted presentation fields only (`display.name`, `display.description`, `pages.<id>.title`, `menus.<id>.label`, `menus.<id>.shortLabel`, `menus.<id>.badge`). Structural/security fields (`path`, `entry`, `remoteName`, `permissions`, `commands`, `rest`, `mcp`) can never be overlaid.
- No generic deep-merge into `ManifestV3`; apply a typed projection helper in the presentation layer.
- Strict limits on file size, nesting depth, and ICU complexity; reject HTML and executable templates.

---

### Server Delivery

Keep `StudioRegistryV2` (`core/plugin-contracts/src/studio.ts`) locale-independent and add optional browser-safe metadata:

```ts
export interface StudioPluginI18nV2 {
  locales: readonly string[];
  /** Content digest across bundled dictionary files (changes without JS rebuild). */
  revision: string;
  /** Project-scoped base URL for lazy dictionary fetch. */
  resourcesBaseUrl: string;
}
```

Routes exposed by `shared/http/src/plugin-registry-routes.ts` and mounted behind normal Gateway auth and project routing (`services/rest-api/app/src/routes/plugins.ts`):

1. **Aggregated manifest metadata (avoids N+1 on Studio boot):**
   ```text
   GET /api/v1/projects/{projectId}/rest/studio/i18n/{locale}.json
   ```
   Returns a compact map `{ pluginId: { revision, manifest } }` for every registered plugin (including headless plugins without `studio.version === 2`).
2. **Lazy per-plugin UI and error dictionary:**
   ```text
   GET /api/v1/projects/{projectId}/rest/plugins/@:scope/:name/locales/:locale.json?v={revision}
   ```
   Enforces:
   - Strict BCP 47 locale allowlist/pattern (rejects traversal tokens with HTTP `400`).
   - Registered plugin lookup, lexical path containment, `realpath` check on plugin root, `dist/locales`, and target file, plus regular-file check.
   - Same authentication and project-isolation rules as `studio/registry` (no reuse of `/widgets/*` auth bypass).
   - `Cache-Control: private, no-cache` with revalidation by default (`immutable` reserved for truly content-addressed paths).
   - Explicit `{locale}` in the URL — no `Accept-Language` header negotiation (avoids `Vary: Origin` conflicts and proxy ambiguity).
3. **Project-scoped override dictionaries (local overlays in v1):**
   Projects may place declarative `kb.plugin-i18n/1` overlay files at:
   ```text
   .kb/i18n/plugins/<pluginId>/<locale>.json
   ```
   Resolution priority per key and per field is:
   `project .kb/i18n/plugins/<pluginId>/<locale>.json` → plugin `dist/locales/<locale>.json` → `en` fallback.
   - Legacy plugins with no `manifest.i18n` automatically receive `StudioPluginEntryV2.i18n` metadata when valid override files exist in the project.
   - Both bundled and override bytes contribute to the SHA-256 `revision` digest.
   - Strict lexical + `realpath` symlink containment keeps lookups strictly inside `.kb/i18n/plugins/`.
   - Malformed override JSON is ignored safely without breaking bundled dictionaries; `KB_*` error overrides are always stripped.
   - Signed, distributable Marketplace `kb.langpack/1` packages remain deferred to Phase 4.

---

### UI Kit, Formatters, and SDK

| Package | Responsibility |
|---|---|
| `core/plugin-contracts` | `PluginI18nManifest`, `StudioPluginI18nV2`, `LocalizedText`, `kb.plugin-i18n/1` types |
| `studio/hooks` | `LocaleContext`, `PluginScopeProvider`, `useLocale()`, `usePluginI18n()`, `useFormatters()` |
| `studio/ui-kit` | `UIKitLocaleProvider`, component defaults (`UIStatusBadge`, `UIFilterBar`, `UIConfirmModal`, `UICopyButton`, `UICommandPalette`, `UIErrorState`, `UIActionOverflow`, `UITimestamp`, `UITable`), pure locale-aware `formatters.ts` |
| `studio/federation` | `PluginScopeProvider` integration for pages and panels, `locale-loader.ts`, error envelope preservation |
| `studio/app` | `SettingsProvider` preference persistence, `LocaleProvider`, Studio `en`/`ru` dictionaries, `useLocalizedPluginNavigation()`, `presentError()`, `format-date.ts` unification, `Intl.Collator` sorting |
| `sdk/sdk/src/studio` | Public re-exports of `useLocale`, `usePluginI18n`, `useFormatters`, and related types |

Formatting rules:
- Use explicit `Intl.DateTimeFormat`, `Intl.NumberFormat`, `Intl.RelativeTimeFormat`, and `Intl.Collator` keyed by `(locale, timeZone, options)`.
- Do not rely on global `dayjs.locale()` for plugin bundles because `dayjs` is not shared in `STUDIO_SHARED_DEPS`.
- Handle Russian plural categories (`one` / `few` / `many` / `other`) via ICU MessageFormat.
- Maintain separate `aria-label` strings and short labels for constrained controls.

---

### Error Presentation (`presentError`)

1. Preserve full validated `ErrorEnvelope` fields (`details`, `actions`, `diagnostics`, `hint`, `code`, `correlationId`) in `studio/data-client/src/client/error-mapper.ts` and `studio/federation/src/error-contract.ts` (aligning with `S-203.5`).
2. Add a browser-safe presenter:
   ```ts
   presentError(envelope, {
     locale,
     pluginId,
     dictionaries,
   })
   ```
3. Resolution rules:
   - Normalize and validate through the ADR-0049 envelope boundary first.
   - Look up `envelope.code` in the platform catalog dictionary for `KB_*` codes, or in the owning plugin's `errors` dictionary for `<PLUGIN>_*` codes.
   - Verify every placeholder required by the localized template is present and a valid string in `envelope.details` (or `envelope.correlationId`).
   - Apply fallback **independently** to `message` and `hint`; never emit raw `{placeholder}` text.
   - Retain `code`, `correlationId`, and safe diagnostic metadata verbatim.
4. Keep the wire contract unchanged in v1. The 3 codes with non-wire `runtimeTemplateParameters` (`KB_RUNTIME_COMMAND_FAILED`, `KB_RUNTIME_UNKNOWN_COMMAND`, `KB_MARKETPLACE_INSTALL_FAILED`) and any code whose producer omits a template detail fall back safely to English.

---

### Mobile Shell, Tauri Native Shell, and Agents

- **Mobile shell (`S-395`):** Define explicit short keys (e.g., `navigation.notifications.shortLabel`, `navigation.apps.shortLabel`) for the 5-column bottom bar at `390×844` and test with Russian plus a `+35%` pseudolocale. Full RTL (`dir="rtl"`) is deferred, though `dir` is wired on `<html>`.
- **Tauri native shell (`studio/native`):** Add optional `setLocale?(locale: SupportedStudioLocale): Promise<void>` to `StudioHostBridge` (`studio/hooks/src/use-host-bridge.ts`). Rust owns the trusted static menu translation table and only accepts an allowlisted locale ID — never arbitrary menu text from WebView. `ios.rs` remains a no-op. `studio/native/launcher/index.html` uses system/saved native locale before Studio loads.
- **Agents (`plugins/agents`):** Keep `agentLanguage: 'auto' | 'ui' | 'en' | 'ru'` independent of `uiLocale` (default `'auto'`, preserving `"Match the user's language."`). Phase 1 localizes agent chat UI chrome only.

---

### Terminology Policy (EN ↔ RU Baseline Glossary)

Adopt a "soft technical" register (matching VS Code and JetBrains): translate actions, navigation, statuses, settings, and guidance; keep established engineering terms (`Git`, `Worktree`, `MCP`, `CLI`, `REST`, `Webhook`, `Docker`, `SSH`, `TLS`, `S3`) and external brand names untranslated.

| English | Russian | Note |
|---|---|---|
| Workspace | Рабочая область | Primary Studio navigation scope |
| Project | Проект | Registered repository |
| Apps | Приложения | Contributed plugin pages |
| Activity | Активность | Activity center & approvals |
| Settings | Настройки | Personal preferences |
| Appearance | Оформление | Theme & Language tab |
| Administration | Администрирование | Platform diagnostics & config |
| Marketplace | Маркетплейс | Plugin & adapter catalog |
| Workflows | Воркфлоу | Or keep consistent across Studio |
| Approval | Подтверждение | Human operator approval |

---

### Phased Rollout

- **Phase 0 (this ADR & spec):** Error catalog audit (completed above), `ADR-0062`, `docs/product/decisions.md` entry, and `S-396` product case.
- **Phase 1 (Studio EN/RU vertical + MF refactor):** Lift `SettingsProvider`, add `LocaleProvider` + `Settings → Appearance` language switcher, remove duplicate `ConfigProvider`/`EventBusProvider` from `PageContainer`, add `PluginScopeProvider`, `UIKitLocaleProvider` + `Intl` formatters, `presentError()`, localize Studio desktop/mobile/pre-auth shell, and prove the full loop on one pilot plugin (page + panel + attention).
- **Phase 2 (Plugin SDK, server delivery & official pool):** `ManifestV3.i18n`, `StudioPluginI18nV2`, aggregated `/studio/i18n/{locale}.json` and project-scoped `/locales/{locale}.json`, `locale-loader.ts`, `@kb-labs/sdk/studio` re-exports, external MF plugin contract test, Tauri `setLocale`, DevKit ICU/parity validator, scaffold template update, and migration of the 8 official product plugins (`mind`, `agents`, `review`, `commit`, `release`, `ops`, `analytics`, `viewer`).
- **Phase 3 (Marketplace & author DX):** Publish-time indexing of versioned `locales` and display metadata in `services/marketplace-registry` (without executing plugin JS), truthful UI language badges in Studio Marketplace, multilingual search, and `kb i18n check / extract / sync` author tooling.
- **Phase 4 (Deferred / separate ADR):** Additional languages (`de`, `es`, `zh`, `ja`), signed `kb.langpack/1` Language Packs, enterprise overrides, schema-driven plugin settings localization, semantic localized activity events (extending ADR-0056), and full RTL layout.

## Consequences

### Positive

- Live language switching works cleanly across desktop, mobile, native Tauri menu, UI Kit, errors, and MF plugins with zero remounts or lost form state.
- Legacy plugins and CLI/MCP/automation stay completely unaffected.
- Bundled dictionaries automatically benefit from existing tarball integrity and Ed25519 signing without changing `marketplace.lock`.
- Project isolation and security boundaries match `studio/registry` rather than creating new auth bypasses.

### Negative

- `SettingsProvider` lifting and `studio/federation` refactoring touch shared Studio infrastructure and require careful regression coverage (`S-362`, `S-395`, `S-203.5`).
- The 3 error codes with non-wire `runtimeTemplateParameters` stay English in Studio until/unless an explicit allowlisted presentation-parameter extension is approved.
- Official plugins and Studio must maintain key parity and ICU validity in CI.

### Alternatives Considered

- **Localizing `StudioRegistryV2` via `?locale=`:** rejected because it couples presentation state to Module Federation initialization, route identity, and `usePluginAttention` subscription keys.
- **Inline `{ en, ru }` objects inside `ManifestV3`:** rejected because it bloats manifests and breaks flat `string` consumers.
- **`Accept-Language` header negotiation on registry/locales:** rejected because explicit URLs avoid `Vary: Origin` conflicts, proxy ambiguity, and overrides of explicit user preferences.
- **Extending `/plugins/.../widgets/*` Gateway auth bypass to locales:** rejected because dictionaries must preserve project isolation and secured authorization.
- **Noisy "unsupported language" banners on plugin pages:** rejected as poor UX; silent per-key fallback plus honest Marketplace badges matches ecosystem practice.
- **Localizing CLI/MCP output:** rejected because developer CLIs and LLM tool schemas rely on stable English contracts.
- **Bundling `kb.langpack/1` Language Packs and `settings.schema` localization into v1:** deferred because `entity-manifest-kind.ts` only dispatches `plugin`/`adapter`/`service` and `StudioPluginEntryV2` does not expose `settings.schema` yet.

## References

- [ADR-0048 — Extension Model](./0048-extension-model-shared-store-pin-sdk-contract.md)
- [ADR-0049 — Unified Error Envelope and Error Catalog](./0049-unified-error-envelope-and-catalog.md)
- [ADR-0050 — Product Cases Are the Specification](./0050-product-cases-are-the-specification.md)
- [ADR-0051 — UX Coherence Contract](./0051-ux-coherence-contract.md)
- [ADR-0052 — Platform-Owned Project Plugin Settings](./0052-platform-owned-project-plugin-settings.md)
- [ADR-0056 — Activity and Interactions](./0056-activity-and-interactions.md)
- [ADR-0057 — Studio Navigation Panels](./0057-studio-navigation-panels.md)
- [S-203 — Consistent actionable outcomes](../qa/scenarios/S-203-ux-coherence-contract.md)
- [S-362 — Studio navigation and personal preferences](../qa/scenarios/S-362-studio-navigation-scope.md)
- [S-395 — Studio responsive mobile and tablet shell](../qa/scenarios/S-395-studio-responsive-navigation.md)
- [S-396 — Studio internationalization and plugin localization contracts](../qa/scenarios/S-396-studio-internationalization.md)
