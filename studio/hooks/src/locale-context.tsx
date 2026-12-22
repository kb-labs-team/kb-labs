import * as React from 'react';
import {
  SUPPORTED_STUDIO_LOCALES,
  type LocalePreference,
  type PluginI18nDictionaryV1,
  type SupportedStudioLocale,
} from '@kb-labs/plugin-contracts/i18n';
import type { PluginScopeContextValue } from './plugin-scope-context.js';
import { formatIcuMessage } from './icu-format.js';

export type LocaleTranslateParams = Readonly<Record<string, string | number>>;

export interface StudioLocaleContextValue {
  preference: LocalePreference;
  locale: SupportedStudioLocale;
  dir: 'ltr' | 'rtl';
  supportedLocales: readonly SupportedStudioLocale[];
  setLocale: (preference: LocalePreference) => void;
  t: (key: string, params?: LocaleTranslateParams, fallback?: string) => string;
  loadPluginDictionary?: (
    scope: PluginScopeContextValue,
    locale: SupportedStudioLocale,
  ) => Promise<PluginI18nDictionaryV1 | null>;
  getCachedPluginDictionary?: (
    scope: PluginScopeContextValue,
    locale: SupportedStudioLocale,
  ) => PluginI18nDictionaryV1 | null | undefined;
}

const DEFAULT_CONTEXT: StudioLocaleContextValue = {
  preference: 'system',
  locale: 'en',
  dir: 'ltr',
  supportedLocales: SUPPORTED_STUDIO_LOCALES,
  setLocale: () => {},
  t: (key, params, fallback) => {
    const template = fallback ?? key;
    if (!params) { return template; }
    const result = formatIcuMessage(template, params, 'en');
    return result.ok ? result.text : template;
  },
};

const StudioLocaleContext = React.createContext<StudioLocaleContextValue>(DEFAULT_CONTEXT);

export function StudioLocaleProvider({
  value,
  children,
}: {
  value: StudioLocaleContextValue;
  children: React.ReactNode;
}) {
  return (
    <StudioLocaleContext.Provider value={value}>
      {children}
    </StudioLocaleContext.Provider>
  );
}

/**
 * Access the active Studio locale, direction, preference setter, and shell translator.
 * Safe to call outside a provider (falls back to `'en'` without throwing).
 */
export function useLocale(): StudioLocaleContextValue {
  return React.useContext(StudioLocaleContext);
}
