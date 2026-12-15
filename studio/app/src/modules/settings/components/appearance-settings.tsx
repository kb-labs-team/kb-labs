import { UIChoiceGroup } from '@kb-labs/studio-ui-kit';
import { useSettings } from '@/providers/settings-provider';
import { useStudioTheme } from '@/hooks/use-studio-theme';
import styles from '../pages/settings.module.css';

const themes = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
  { value: 'auto', label: 'Automatic' },
] as const;

const fontSizes = [
  { value: 'small', label: 'Small', description: '13px' },
  { value: 'medium', label: 'Medium', description: '14px · Default' },
  { value: 'large', label: 'Large', description: '16px' },
] as const;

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
  const { settings, updateSettings } = useSettings();

  return (
    <>
      <section className={styles.section}>
        <h2>Theme</h2>
        <p>Choose a color theme or follow your system appearance.</p>
        <UIChoiceGroup label="Theme" value={theme}
          options={themes.map(option => ({
            ...option, preview: <ThemePreview theme={option.value} />,
          }))}
          onChange={value => {
            if (value === 'dark' || value === 'light' || value === 'auto') {
              setTheme(value);
            }
          }} />
      </section>
      <section className={styles.section}>
        <h2>Font size</h2>
        <p>Adjust the base text size across Studio.</p>
        <UIChoiceGroup
          label="Font size"
          layout="compact"
          value={settings.appearance.fontSize}
          options={[...fontSizes]}
          onChange={value => {
            if (value === 'small' || value === 'medium' || value === 'large') {
              updateSettings({ appearance: { ...settings.appearance, fontSize: value } });
            }
          }}
        />
      </section>
    </>
  );
}
