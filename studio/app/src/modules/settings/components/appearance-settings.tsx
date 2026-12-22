import { UIChoiceGroup } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { useStudioTheme } from '@/hooks/use-studio-theme';
import styles from '../pages/settings.module.css';

function ThemePreview({ theme }: { theme: 'dark' | 'light' | 'auto' }) {
  return (
    <span className={styles.preview} aria-hidden="true">
      <span className={styles.previewCanvas} data-theme={theme === 'auto' ? 'light' : theme}>
        <span className={styles.previewRail}>
          <i /><i /><i /><i />
        </span>
        <span className={styles.previewPanel}>
          <i /><i /><i />
        </span>
        <span className={styles.previewContent}>
          <i /><i /><i />
        </span>
      </span>
      {theme === 'auto' && (
        <span className={styles.previewDark}>
          <span className={styles.previewRail}><i /><i /><i /><i /></span>
          <span className={styles.previewPanel}><i /><i /><i /></span>
          <span className={styles.previewContent}><i /><i /><i /></span>
        </span>
      )}
    </span>
  );
}

export function AppearanceSettings() {
  const { theme, setTheme } = useStudioTheme();
  const { preference, locale, supportedLocales, setLocale, t } = useLocale();

  const themeOptions = [
    { value: 'dark', label: t('settings.theme.dark', undefined, 'Dark') },
    { value: 'light', label: t('settings.theme.light', undefined, 'Light') },
    { value: 'auto', label: t('settings.theme.auto', undefined, 'Automatic') },
  ] as const;

  const languageOptions = [
    {
      value: 'system',
      label: t('settings.language.system', undefined, 'Automatic'),
    },
    ...supportedLocales.map((code) => ({
      value: code,
      // Always render endonyms so users can always recognize and return to their language.
      label: code === 'ru' ? 'Русский' : 'English',
    })),
  ];

  const resolvedEndonym = locale === 'ru' ? 'Русский' : 'English';

  return (
    <>
      <section className={styles.section}>
        <h2>{t('settings.theme.heading', undefined, 'Theme')}</h2>
        <p>{t('settings.theme.description', undefined, 'Choose a color theme or follow your system appearance.')}</p>
        <UIChoiceGroup
          label={t('settings.theme.label', undefined, 'Theme')}
          value={theme}
          options={themeOptions.map((option) => ({
            ...option,
            preview: <ThemePreview theme={option.value} />,
          }))}
          onChange={(value) => {
            if (value === 'dark' || value === 'light' || value === 'auto') {
              setTheme(value);
            }
          }}
        />
      </section>

      <section className={styles.section}>
        <h2>{t('settings.language.heading', undefined, 'Language')}</h2>
        <p>
          {t(
            'settings.language.description',
            undefined,
            'Choose the interface language for Studio. CLI, MCP schemas, and protocol logs remain in English.',
          )}
        </p>
        <UIChoiceGroup
          label={t('settings.language.label', undefined, 'Language')}
          value={preference}
          options={languageOptions}
          onChange={(value) => {
            if (value === 'system' || supportedLocales.includes(value as (typeof supportedLocales)[number])) {
              setLocale(value as 'system' | 'en' | 'ru');
            }
          }}
        />
        {preference === 'system' && (
          <p className={styles.help} style={{ marginTop: 8 }}>
            {t(
              'settings.language.systemHint',
              { resolved: resolvedEndonym },
              `Matches your system or browser language (currently ${resolvedEndonym}).`,
            )}
          </p>
        )}
      </section>
    </>
  );
}
