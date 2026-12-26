import { Navigate, useParams } from 'react-router-dom';
import { useLocale, useShellBack } from '@kb-labs/studio-hooks';
import { UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import { AppearanceSettings } from '../components/appearance-settings';
import { DataPrivacySettings } from '../components/data-privacy-settings';
import { ExperimentalSettings } from '../components/experimental-settings';
import { NavigationSettings } from '../components/navigation-settings';
import styles from './settings.module.css';

function GeneralSettings() {
  return (
    <>
      <AppearanceSettings />
      <DataPrivacySettings />
      <ExperimentalSettings />
    </>
  );
}

export function SettingsPage() {
  useShellBack({ hidden: true });
  const { t } = useLocale();
  const { tab } = useParams();
  const auth = useAuth();
  const access = getStudioAccess(auth);

  if (tab === 'privacy' || tab === 'experimental') {
    return <Navigate to="/settings" replace />;
  }
  if (tab === 'execution') {
    return <Navigate to={access.canViewPlatform ? '/admin/platform/nodes' : '/settings'} replace />;
  }

  const isNavigation = tab === 'navigation';

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={
          isNavigation
            ? t('settings.pages.navigation.title', undefined, 'Navigation')
            : t('settings.pages.general.title', undefined, 'General')
        }
        description={
          isNavigation
            ? t('settings.pages.navigation.description', undefined, 'Organize installed apps in your sidebar.')
            : t('settings.pages.general.description', undefined, 'Personalize appearance, language, local backups, and developer options.')
        }
      />
      <div className={styles.settingsBody}>
        {isNavigation ? <NavigationSettings /> : <GeneralSettings />}
      </div>
    </UIPage>
  );
}
