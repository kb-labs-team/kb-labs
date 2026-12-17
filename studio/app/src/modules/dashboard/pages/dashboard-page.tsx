import { ActivityTimelineWidget } from '../components/ActivityTimelineWidget';
import { PluginHealthWidget } from '../components/PluginHealthWidget';
import { SystemResourcesWidget } from '../components/SystemResourcesWidget';
import styles from './dashboard-page.module.css';

export function DashboardPage() {
  return (
    <div className={styles.grid}>
      <div className={styles.fullWidth}>
        <SystemResourcesWidget />
      </div>
      <div className={styles.activity}>
        <ActivityTimelineWidget />
      </div>
      <div className={styles.plugins}>
        <PluginHealthWidget />
      </div>
    </div>
  );
}
