import * as React from 'react';
import type {
  LocalizedText,
  PluginI18nDictionaryV1,
  SupportedStudioLocale,
} from '@kb-labs/plugin-contracts/i18n';
import { formatIcuMessage } from './icu-format.js';
import { useLocale, type LocaleTranslateParams } from './locale-context.js';
import { usePluginScope, type PluginScopeContextValue } from './plugin-scope-context.js';

export interface UsePluginI18nReturn {
  locale: SupportedStudioLocale;
  dir: 'ltr' | 'rtl';
  ready: boolean;
  t: (key: string, params?: LocaleTranslateParams, fallback?: string) => string;
  formatError: (
    code: string,
    details?: Readonly<Record<string, string | number>>,
    fallback?: { message?: string; hint?: string },
  ) => { message?: string; hint?: string };
}

function renderTemplate(
  template: string | undefined,
  params: LocaleTranslateParams | undefined,
  locale: SupportedStudioLocale,
): string | null {
  if (template === undefined) { return null; }
  const res = formatIcuMessage(template, params, locale);
  return res.ok ? res.text : null;
}

/**
 * Resolve a declarative `LocalizedText` (e.g. from `StudioAttention`) against a
 * plugin dictionary without tearing down external subscriptions.
 */
export function resolveLocalizedText(
  localized: LocalizedText | undefined,
  fallback: string,
  locale: SupportedStudioLocale,
  activeDictionary?: PluginI18nDictionaryV1 | null,
  englishDictionary?: PluginI18nDictionaryV1 | null,
): string {
  if (!localized) { return fallback; }
  const activeRendered = renderTemplate(activeDictionary?.ui?.[localized.key], localized.params, locale);
  if (activeRendered !== null) { return activeRendered; }
  const enRendered = renderTemplate(englishDictionary?.ui?.[localized.key], localized.params, 'en');
  if (enRendered !== null) { return enRendered; }
  return localized.fallback || fallback;
}

/**
 * Plugin translation hook shared across both MF pages and `PluginContextPanel`.
 * - Resolves the active locale lazily via host-provided `loadPluginDictionary`.
 * - Falls back per-key to `en.json`, then explicit `fallback`, then raw `key`.
 * - Never throws for legacy plugins without `i18n` declarations.
 * - Never allows overriding platform `KB_*` error codes.
 */
export function usePluginI18n(explicitPluginId?: string): UsePluginI18nReturn {
  const { locale, dir, loadPluginDictionary, getCachedPluginDictionary } = useLocale();
  const pluginScope = usePluginScope();
  const scope = React.useMemo<PluginScopeContextValue | null>(() => {
    if (pluginScope && (!explicitPluginId || pluginScope.pluginId === explicitPluginId)) {
      return pluginScope;
    }
    if (explicitPluginId) {
      return { pluginId: explicitPluginId, projectId: pluginScope?.projectId ?? null };
    }
    return null;
  }, [pluginScope, explicitPluginId]);

  const [, bump] = React.useReducer((n: number) => n + 1, 0);
  const canLoad = Boolean(scope?.i18n && loadPluginDictionary);

  const activeDict = scope && canLoad ? getCachedPluginDictionary?.(scope, locale) : undefined;
  const enDict = scope && canLoad && locale !== 'en'
    ? getCachedPluginDictionary?.(scope, 'en')
    : activeDict;

  React.useEffect(() => {
    if (!scope || !scope.i18n || !loadPluginDictionary) {
      return;
    }
    let cancelled = false;
    const targets: SupportedStudioLocale[] = locale === 'en' ? ['en'] : [locale, 'en'];
    const pending = targets.filter(
      (target) => scope.i18n!.locales.includes(target) && getCachedPluginDictionary?.(scope, target) === undefined,
    );
    if (pending.length === 0) {
      return;
    }
    void Promise.all(pending.map((target) => loadPluginDictionary(scope, target))).then(() => {
      if (!cancelled) {
        bump();
      }
    });
    return () => { cancelled = true; };
  }, [scope, locale, loadPluginDictionary, getCachedPluginDictionary]);

  const t = React.useCallback((
    key: string,
    params?: LocaleTranslateParams,
    fallback?: string,
  ): string => {
    const fromActive = renderTemplate(activeDict?.ui?.[key], params, locale);
    if (fromActive !== null) { return fromActive; }
    if (locale !== 'en') {
      const fromEn = renderTemplate(enDict?.ui?.[key], params, 'en');
      if (fromEn !== null) { return fromEn; }
    }
    const base = fallback ?? key;
    if (!params) { return base; }
    const fromFallback = renderTemplate(base, params, locale);
    return fromFallback ?? base;
  }, [activeDict, enDict, locale]);

  const formatError = React.useCallback((
    code: string,
    details?: Readonly<Record<string, string | number>>,
    fallback?: { message?: string; hint?: string },
  ): { message?: string; hint?: string } => {
    // Plugins cannot override platform KB_* error codes.
    if (code.startsWith('KB_')) {
      return { message: fallback?.message, hint: fallback?.hint };
    }
    const activeEntry = activeDict?.errors?.[code];
    const enEntry = locale !== 'en' ? enDict?.errors?.[code] : activeEntry;
    const message = renderTemplate(activeEntry?.message, details, locale)
      ?? renderTemplate(enEntry?.message, details, 'en')
      ?? fallback?.message;
    const hint = renderTemplate(activeEntry?.hint, details, locale)
      ?? renderTemplate(enEntry?.hint, details, 'en')
      ?? fallback?.hint;
    return { message, hint };
  }, [activeDict, enDict, locale]);

  const ready = !canLoad
    || !scope?.i18n?.locales.includes(locale)
    || activeDict !== undefined;

  return React.useMemo(
    () => ({ locale, dir, ready, t, formatError }),
    [locale, dir, ready, t, formatError],
  );
}
