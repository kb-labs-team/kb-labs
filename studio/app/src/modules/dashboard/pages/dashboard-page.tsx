import { ActivityTimelineWidget } from '../components/ActivityTimelineWidget';
import { FirstWinMissionCard } from '../components/FirstWinMissionCard';
import { InstalledAppsWidget } from '../components/InstalledAppsWidget';
import { ProjectOverviewStrip } from '../components/ProjectOverviewStrip';
import styles from './dashboard-page.module.css';

export function DashboardPage() {
  return (
    <div className={styles.grid}>
      <div className={styles.fullWidth}>
        <FirstWinMissionCard />
      </div>
      <div className={styles.fullWidth}>
        <ProjectOverviewStrip />
      </div>
      <div className={styles.apps}>
        <InstalledAppsWidget />
      </div>
      <div className={styles.activity}>
        <ActivityTimelineWidget />
      </div>
    </div>
  );
}
