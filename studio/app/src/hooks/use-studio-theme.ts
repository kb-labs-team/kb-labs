import * as React from 'react';
import { useKBTheme, type ThemeMode } from '@/components/ui';
import { useSettings } from '@/providers/settings-provider';

/** Apply an explicit preference to the displayed theme and saved settings. */
export function useStudioTheme() {
  const { theme, resolvedTheme, setTheme } = useKBTheme();
  const { settings, updateSettings } = useSettings();
  const setStudioTheme = React.useCallback((next: ThemeMode) => {
    setTheme(next);
    updateSettings({ appearance: { ...settings.appearance, theme: next } });
  }, [setTheme, settings.appearance, updateSettings]);

  return { theme, resolvedTheme, setTheme: setStudioTheme };
}
