import * as React from 'react';
import {
  SUPPORTED_STUDIO_LOCALES,
  normalizeStudioLocale,
  type LocalePreference,
  type SupportedStudioLocale,
} from '@kb-labs/plugin-contracts/i18n';
import {
  StudioLocaleProvider,
  formatIcuMessage,
  getStudioHostBridge,
  type LocaleTranslateParams,
  type PluginScopeContextValue,
  type StudioLocaleContextValue,
} from '@kb-labs/studio-hooks';
import {
  getCachedPluginLocaleDictionary,
  loadPluginLocaleDictionary,
} from '@kb-labs/studio-federation';
import { useSettings } from './settings-provider';
import { studioConfig } from '@/config/studio.config';
import enMessages from '@/i18n/locales/en';
import ruMessages from '@/i18n/locales/ru';

type MessageTree = Record<string, unknown>;

const STUDIO_MESSAGES: Record<SupportedStudioLocale, MessageTree> = {
  en: enMessages as MessageTree,
  ru: ruMessages as MessageTree,
};

function lookupMessage(tree: MessageTree, key: string): string | undefined {
  const parts = key.split('.');
  let current: unknown = tree;
  for (const part of parts) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === 'string' ? current : undefined;
}

function detectSystemLocale(): SupportedStudioLocale {
  const bridgeLocale = getStudioHostBridge().locale;
  if (bridgeLocale) {
    return normalizeStudioLocale(bridgeLocale);
  }
  if (typeof navigator !== 'undefined') {
    return normalizeStudioLocale(navigator.language);
  }
  return 'en';
}

export function resolveLocalePreference(preference: LocalePreference): SupportedStudioLocale {
  if (preference === 'system') {
    return detectSystemLocale();
  }
  return preference;
}

export function StudioAppLocaleProvider({ children }: { children: React.ReactNode }) {
  const { settings, updateSettings } = useSettings();
  const preference = settings.appearance.locale;
  const locale = React.useMemo(() => resolveLocalePreference(preference), [preference]);
  const dir: 'ltr' | 'rtl' = 'ltr';

  React.useLayoutEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
      document.documentElement.dir = dir;
    }
  }, [locale, dir]);

  React.useEffect(() => {
    const bridge = getStudioHostBridge();
    if (!bridge.setLocale) { return; }
    try {
      const result = bridge.setLocale(locale);
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => {
          // Ignore legacy or restricted host bridge failures safely.
        });
      }
    } catch {
      // Ignore host bridge errors safely.
    }
  }, [locale]);

  const setLocale = React.useCallback((next: LocalePreference) => {
    updateSettings({
      appearance: {
        ...settings.appearance,
        locale: next,
      },
    });
  }, [settings.appearance, updateSettings]);

  const t = React.useCallback((
    key: string,
    params?: LocaleTranslateParams,
    fallback?: string,
  ): string => {
    const primary = lookupMessage(STUDIO_MESSAGES[locale], key);
    const english = locale !== 'en' ? lookupMessage(STUDIO_MESSAGES.en, key) : primary;
    const candidates = [primary, english, fallback].filter((item): item is string => typeof item === 'string');

    for (const template of candidates) {
      if (!params) { return template; }
      const formatted = formatIcuMessage(template, params, template === primary ? locale : 'en');
      if (formatted.ok) { return formatted.text; }
    }
    return fallback ?? key;
  }, [locale]);

  const loadPluginDict = React.useCallback(
    (scope: PluginScopeContextValue, targetLocale: SupportedStudioLocale) =>
      loadPluginLocaleDictionary(scope, targetLocale, { token: studioConfig.gatewayToken }),
    [],
  );

  const getCachedPluginDict = React.useCallback(
    (scope: PluginScopeContextValue, targetLocale: SupportedStudioLocale) =>
      getCachedPluginLocaleDictionary(scope, targetLocale),
    [],
  );

  const value = React.useMemo<StudioLocaleContextValue>(() => ({
    preference,
    locale,
    dir,
    supportedLocales: SUPPORTED_STUDIO_LOCALES,
    setLocale,
    t,
    loadPluginDictionary: loadPluginDict,
    getCachedPluginDictionary: getCachedPluginDict,
  }), [preference, locale, dir, setLocale, t, loadPluginDict, getCachedPluginDict]);

  return (
    <StudioLocaleProvider value={value}>
      {children}
    </StudioLocaleProvider>
  );
}
