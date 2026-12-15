import { useParams } from 'react-router-dom';
import { AppearanceSettings } from '../components/appearance-settings';
import { DataPrivacySettings } from '../components/data-privacy-settings';
import { ExperimentalSettings } from '../components/experimental-settings';
import { NavigationSettings } from '../components/navigation-settings';
import styles from './settings.module.css';

const pages = {
  appearance: { title: 'Appearance', description: 'Personalize how Studio looks on this device.', content: AppearanceSettings },
  navigation: { title: 'Navigation', description: 'Organize contributed Apps in your sidebar.', content: NavigationSettings },
  privacy: { title: 'Data & Privacy', description: 'Manage your locally stored preferences and backups.', content: DataPrivacySettings },
  experimental: { title: 'Experimental', description: 'Manage access to in-progress Studio features.', content: ExperimentalSettings },
};

export function SettingsPage() {
  const { tab } = useParams();
  const page = tab && Object.prototype.hasOwnProperty.call(pages, tab)
    ? pages[tab as keyof typeof pages]
    : pages.appearance;
  const Content = page.content;

  return (
    <section className={styles.page}>
      <header className={styles.header}>
        <h1>{page.title}</h1>
        <p>{page.description}</p>
      </header>
      <Content />
    </section>
  );
}
