'use client';

import { createContext, useContext, useEffect, useLayoutEffect, useState } from 'react';

type ThemeMode = 'light' | 'dark' | 'system';
type ResolvedTheme = 'light' | 'dark';

const ThemeContext = createContext<{ theme: ResolvedTheme; mode: ThemeMode; setMode: (mode: ThemeMode) => void; toggle: () => void }>({
  theme: 'light',
  mode: 'system',
  setMode: () => {},
  toggle: () => {},
});

export function useTheme() {
  return useContext(ThemeContext);
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  // Keep the first client render identical to the server render, then adopt the
  // theme already applied by the inline bootstrap script before syncing anything back.
  const [hydrated, setHydrated] = useState(false);
  const [theme, setTheme] = useState<ResolvedTheme>('light');
  const [mode, setModeState] = useState<ThemeMode>('system');

  useLayoutEffect(() => {
    const bootstrappedMode = document.documentElement.getAttribute('data-theme-mode');
    const bootstrappedTheme = document.documentElement.getAttribute('data-theme');
    let storedMode: ThemeMode = 'system';
    try {
      const saved = localStorage.getItem('docs-theme');
      if (saved === 'dark' || saved === 'light' || saved === 'system') storedMode = saved;
    } catch {
      // ignore storage access issues
    }
    const nextMode: ThemeMode =
      bootstrappedMode === 'dark' || bootstrappedMode === 'light' || bootstrappedMode === 'system'
        ? bootstrappedMode
        : storedMode;
    const nextTheme: ResolvedTheme =
      bootstrappedTheme === 'dark' || bootstrappedTheme === 'light'
        ? bootstrappedTheme
        : nextMode === 'system'
          ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
          : nextMode;

    setModeState(nextMode);
    setTheme(nextTheme);
    setHydrated(true);
  }, []);

  useLayoutEffect(() => {
    if (!hydrated) return;
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('data-theme-mode', mode);
  }, [hydrated, mode, theme]);

  useEffect(() => {
    if (!hydrated) return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const updateFromSystem = () => {
      if (mode === 'system') setTheme(media.matches ? 'dark' : 'light');
    };
    media.addEventListener('change', updateFromSystem);
    if (mode === 'system') updateFromSystem();
    return () => media.removeEventListener('change', updateFromSystem);
  }, [hydrated, mode]);

  const toggle = () => {
    const next: ThemeMode = mode === 'system' ? 'light' : mode === 'light' ? 'dark' : 'system';
    setMode(next);
  };

  const setMode = (next: ThemeMode) => {
    try {
      localStorage.setItem('docs-theme', next);
    } catch {
      // ignore storage access issues
    }
    setModeState(next);
    if (next === 'system') setTheme(window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    else setTheme(next);
  };

  return (
    <ThemeContext.Provider value={{ theme, mode, setMode, toggle }}>
      {children}
    </ThemeContext.Provider>
  );
}
