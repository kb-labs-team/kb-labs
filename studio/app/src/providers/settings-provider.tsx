import * as React from 'react';
import {
  SUPPORTED_STUDIO_LOCALES,
  type LocalePreference,
  type SupportedStudioLocale,
} from '@kb-labs/plugin-contracts/i18n';
import type { FeatureId } from '@/config/feature-flags';
import {
  EMPTY_NAVIGATION_PREFERENCES,
  migrateNavigationSettings,
  type CustomNavigationSection,
  type NavigationPreferences,
} from '@/utils/navigation-settings-migration';

export type { CustomNavigationSection, NavigationPreferences, LocalePreference, SupportedStudioLocale };

export interface UserSettings {
  appearance: {
    theme: 'light' | 'dark' | 'auto';
    locale: LocalePreference;
  };
  experimental: {
    /** Explicit per-feature overrides of the flag's defaultEnabled value */
    featurePreferences: Partial<Record<FeatureId, boolean>>;
  };
  navigation: NavigationPreferences;
}

const DEFAULT_SETTINGS: UserSettings = {
  appearance: {
    theme: 'auto',
    locale: 'system',
  },
  experimental: {
    featurePreferences: {},
  },
  navigation: EMPTY_NAVIGATION_PREFERENCES,
};

function parseThemePreference(value: unknown): UserSettings['appearance']['theme'] {
  return value === 'light' || value === 'dark' || value === 'auto' ? value : DEFAULT_SETTINGS.appearance.theme;
}

function parseLocalePreference(value: unknown): LocalePreference {
  if (value === 'system') { return 'system'; }
  return SUPPORTED_STUDIO_LOCALES.includes(value as SupportedStudioLocale)
    ? (value as SupportedStudioLocale)
    : DEFAULT_SETTINGS.appearance.locale;
}

function loadLegacyTheme(): UserSettings['appearance']['theme'] | undefined {
  try {
    const legacy = localStorage.getItem('studio-ui-theme');
    if (legacy === 'light' || legacy === 'dark' || legacy === 'auto') {
      return legacy;
    }
  } catch {
    // Ignore storage access errors.
  }
  return undefined;
}

interface SettingsContextValue {
  settings: UserSettings;
  updateSettings: (updates: Partial<UserSettings>) => void;
  resetSettings: () => void;
  exportSettings: () => void;
  importSettings: (jsonString: string) => void;
}

const SettingsContext = React.createContext<SettingsContextValue | undefined>(undefined);

const STORAGE_KEY = 'kb-studio-settings';

export function SettingsProvider({ children }: { children: React.ReactNode }) {
  const [settings, setSettings] = React.useState<UserSettings>(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        // Deep merge to ensure new fields are properly initialized
        return {
          appearance: {
            theme: parseThemePreference(parsed.appearance?.theme ?? loadLegacyTheme()),
            locale: parseLocalePreference(parsed.appearance?.locale),
          },
          experimental: { ...DEFAULT_SETTINGS.experimental, ...(parsed.experimental || {}) },
          navigation: migrateNavigationSettings(parsed.navigation),
        };
      }
      const legacyTheme = loadLegacyTheme();
      if (legacyTheme) {
        return {
          ...DEFAULT_SETTINGS,
          appearance: {
            ...DEFAULT_SETTINGS.appearance,
            theme: legacyTheme,
          },
        };
      }
    } catch (error) {
      console.error('Failed to load settings:', error);
    }
    return DEFAULT_SETTINGS;
  });

  // Save to localStorage whenever settings change
  React.useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch (error) {
      console.error('Failed to save settings:', error);
    }
  }, [settings]);

  const updateSettings = React.useCallback((updates: Partial<UserSettings>) => {
    setSettings((prev) => ({
      ...prev,
      ...updates,
      appearance: {
        ...prev.appearance,
        ...(updates.appearance || {}),
      },
      experimental: {
        ...prev.experimental,
        ...(updates.experimental || {}),
      },
      navigation: {
        ...prev.navigation,
        ...(updates.navigation || {}),
      },
    }));
  }, []);

  const resetSettings = React.useCallback(() => {
    setSettings(DEFAULT_SETTINGS);
    localStorage.removeItem(STORAGE_KEY);
  }, []);

  const exportSettings = React.useCallback(() => {
    const json = JSON.stringify(settings, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `kb-studio-settings-${new Date().toISOString().split('T')[0]}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, [settings]);

  const importSettings = React.useCallback((jsonString: string) => {
    try {
      const parsed = JSON.parse(jsonString);
      setSettings({
        ...DEFAULT_SETTINGS,
        ...parsed,
        appearance: {
          theme: parseThemePreference(parsed.appearance?.theme),
          locale: parseLocalePreference(parsed.appearance?.locale),
        },
        experimental: { ...DEFAULT_SETTINGS.experimental, ...(parsed.experimental || {}) },
        navigation: migrateNavigationSettings(parsed.navigation),
      });
    } catch {
      throw new Error('Invalid settings file');
    }
  }, []);

  const value = React.useMemo(
    () => ({ settings, updateSettings, resetSettings, exportSettings, importSettings }),
    [settings, updateSettings, resetSettings, exportSettings, importSettings]
  );

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useOptionalSettings() {
  return React.useContext(SettingsContext);
}

export function useSettings() {
  const context = React.useContext(SettingsContext);
  if (!context) {
    throw new Error('useSettings must be used within SettingsProvider');
  }
  return context;
}
