import * as React from 'react';
import { ConfigProvider, App } from 'antd';
import type { ConfigProviderProps } from 'antd';
import { createStudioTheme } from '@kb-labs/studio-hooks';

export type ThemeMode = 'light' | 'dark' | 'auto';

export interface KBConfigProviderProps extends Omit<ConfigProviderProps, 'theme'> {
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

export function KBConfigProvider({
  defaultTheme = 'auto',
  storageKey = 'studio-ui-theme',
  children,
  ...configProps
}: KBConfigProviderProps) {
  // Get initial theme
  const getInitialTheme = (): ThemeMode => {
    if (typeof window === 'undefined') {return defaultTheme;}
    const stored = localStorage.getItem(storageKey) as ThemeMode;
    return stored || defaultTheme;
  };

  const [theme, setTheme] = React.useState<ThemeMode>(getInitialTheme);
  const preference = React.useMemo(() => theme === 'auto' && typeof window !== 'undefined'
    ? window.matchMedia('(prefers-color-scheme: dark)') : null, [theme]);
  const prefersDark = React.useSyncExternalStore(
    React.useCallback(listener => {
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
    if (typeof window === 'undefined') {return;}
    
    const root = document.documentElement;
    root.classList.remove('light', 'dark');
    root.classList.add(actualTheme);
    root.setAttribute('data-theme', actualTheme);

    const themeColorMeta = document.querySelector('meta[name="theme-color"]');
    if (themeColorMeta) {
      themeColorMeta.setAttribute('content', actualTheme === 'dark' ? '#0F1014' : '#FAFAFA'); // studio-standards-ignore: browser theme-color meta
    }
  }, [actualTheme]);

  // Store theme in localStorage (non-blocking)
  React.useEffect(() => {
    if (typeof window === 'undefined') {return;}
    localStorage.setItem(storageKey, theme);
  }, [theme, storageKey]);

  const themeConfig = React.useMemo(createStudioTheme, []);
  const value = React.useMemo(() => ({ theme, resolvedTheme: actualTheme, setTheme }), [theme, actualTheme, setTheme]);

  return (
    <KBConfigProviderContext.Provider value={value}>
      <ConfigProvider theme={themeConfig} wave={{ disabled: true }} {...configProps}>
        <App>
          {children}
        </App>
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

