import * as React from 'react';
import { ConfigProvider, App } from 'antd';
import type { ConfigProviderProps } from 'antd';
import enUS from 'antd/locale/en_US';
import ruRU from 'antd/locale/ru_RU';
import { createStudioTheme, useLocale } from '@kb-labs/studio-hooks';
import {
  registerUIMessageInstance,
  registerUINotificationInstance,
  UIKitLocaleProvider,
  type UIMessageAPI,
  type UINotificationAPI,
} from '@kb-labs/studio-ui-kit';
import { useOptionalSettings } from '@/providers/settings-provider';

export type ThemeMode = 'light' | 'dark' | 'auto';

export interface KBConfigProviderProps extends Omit<ConfigProviderProps, 'theme' | 'locale'> {
  defaultTheme?: ThemeMode;
  storageKey?: string;
  children: React.ReactNode;
}

const KBConfigProviderContext = React.createContext<{
  theme: ThemeMode;
  resolvedTheme: 'light' | 'dark';
  setTheme: (theme: ThemeMode) => void;
}>({
  theme: 'auto',
  resolvedTheme: 'light',
  setTheme: () => {},
});

const ANTD_LOCALES = {
  en: enUS,
  ru: ruRU,
} as const;

function UIMessageBridge() {
  const { message, notification } = App.useApp();
  React.useEffect(() => {
    registerUIMessageInstance(message as unknown as UIMessageAPI);
    registerUINotificationInstance(notification as unknown as UINotificationAPI);
    return () => {
      registerUIMessageInstance(null);
      registerUINotificationInstance(null);
    };
  }, [message, notification]);
  return null;
}

export function KBConfigProvider({
  defaultTheme = 'auto',
  storageKey = 'studio-ui-theme',
  children,
  ...configProps
}: KBConfigProviderProps) {
  const settingsCtx = useOptionalSettings();
  const { locale } = useLocale();
  const [fallbackTheme, setFallbackTheme] = React.useState<ThemeMode>(() => {
    if (typeof window === 'undefined') { return defaultTheme; }
    const stored = localStorage.getItem(storageKey) as ThemeMode | null;
    return stored || defaultTheme;
  });
  const theme: ThemeMode = settingsCtx ? (settingsCtx.settings.appearance.theme ?? defaultTheme) : fallbackTheme;

  const setTheme = React.useCallback((next: ThemeMode) => {
    if (settingsCtx) {
      settingsCtx.updateSettings({
        appearance: {
          ...settingsCtx.settings.appearance,
          theme: next,
        },
      });
    } else {
      setFallbackTheme(next);
    }
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(storageKey, next);
      } catch {
        // Ignore storage write errors.
      }
    }
  }, [settingsCtx, storageKey]);

  const preference = React.useMemo(() => theme === 'auto' && typeof window !== 'undefined'
    ? window.matchMedia('(prefers-color-scheme: dark)') : null, [theme]);
  const prefersDark = React.useSyncExternalStore(
    React.useCallback((listener) => {
      preference?.addEventListener('change', listener);
      return () => preference?.removeEventListener('change', listener);
    }, [preference]),
    () => preference?.matches ?? false,
    () => false,
  );
  const actualTheme = theme === 'auto' ? (prefersDark ? 'dark' : 'light') : theme;

  // Apply theme class SYNCHRONOUSLY on mount and theme change
  // This ensures CSS variables are correct before tokens are computed
  React.useLayoutEffect(() => {
    if (typeof window === 'undefined') { return; }

    const root = document.documentElement;
    root.classList.remove('light', 'dark');
    root.classList.add(actualTheme);
    root.setAttribute('data-theme', actualTheme);

    const themeColorMeta = document.querySelector('meta[name="theme-color"]');
    if (themeColorMeta) {
      themeColorMeta.setAttribute('content', actualTheme === 'dark' ? '#0F1014' : '#FAFAFA'); // studio-standards-ignore: browser theme-color meta
    }
  }, [actualTheme]);

  const themeConfig = React.useMemo(() => createStudioTheme(actualTheme), [actualTheme]);
  const antdLocale = ANTD_LOCALES[locale] ?? enUS;
  const value = React.useMemo(() => ({ theme, resolvedTheme: actualTheme, setTheme }), [theme, actualTheme, setTheme]);

  return (
    <KBConfigProviderContext.Provider value={value}>
      <ConfigProvider theme={themeConfig} locale={antdLocale} wave={{ disabled: true }} {...configProps}>
        <UIKitLocaleProvider locale={locale}>
          <App>
            <UIMessageBridge />
            {children}
          </App>
        </UIKitLocaleProvider>
      </ConfigProvider>
    </KBConfigProviderContext.Provider>
  );
}

export function useKBTheme() {
  const context = React.useContext(KBConfigProviderContext);
  if (context === undefined) {
    throw new Error('useKBTheme must be used within KBConfigProvider');
  }
  return context;
}
