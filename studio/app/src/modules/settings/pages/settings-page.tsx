import { useParams } from 'react-router-dom';
import { useLocale, useShellBack } from '@kb-labs/studio-hooks';
import { UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import { AppearanceSettings } from '../components/appearance-settings';
import { DataPrivacySettings } from '../components/data-privacy-settings';
import { ExecutionSettings } from '../components/execution-settings';
import { ExperimentalSettings } from '../components/experimental-settings';
import { NavigationSettings } from '../components/navigation-settings';
import styles from './settings.module.css';

const pageContent = {
  appearance: AppearanceSettings,
  execution: ExecutionSettings,
  navigation: NavigationSettings,
  privacy: DataPrivacySettings,
  experimental: ExperimentalSettings,
} as const;

export function SettingsPage() {
  useShellBack({ hidden: true });
  const { t } = useLocale();
  const { tab } = useParams();
  const key: keyof typeof pageContent = tab && Object.prototype.hasOwnProperty.call(pageContent, tab)
    ? (tab as keyof typeof pageContent)
    : 'appearance';
  const Content = pageContent[key];

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t(`settings.pages.${key}.title`)}
        description={t(`settings.pages.${key}.description`)}
      />
      <div className={styles.settingsBody}>
        <Content />
      </div>
    </UIPage>
  );
}
