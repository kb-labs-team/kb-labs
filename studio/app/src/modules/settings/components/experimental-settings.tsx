import { UISwitch, UITag, UITooltip } from '@kb-labs/studio-ui-kit';
import { useFeatureFlags } from '@/hooks/use-feature-flags';
import { FEATURE_FLAGS } from '@/config/feature-flags';
import styles from '../pages/settings.module.css';

export function ExperimentalSettings() {
  const { isEnabled, toggleFeature } = useFeatureFlags();
  return (
    <section className={styles.section}>
      <h2>Feature switches</h2>
      <p>Control access to in-progress and admin-only UI on this device.</p>
      {Object.values(FEATURE_FLAGS).map(feature => (
        <div key={feature.id} className={styles.row}>
          <div>
            <h3>{feature.name} <UITag>{feature.status.toUpperCase()}</UITag></h3>
            <p>{feature.description}</p>
            {feature.details && <UITooltip title={feature.details}><span className={styles.help} tabIndex={0}>Learn more</span></UITooltip>}
            <span className={styles.risk}>Risk · {feature.risk}</span>
          </div>
          <UISwitch aria-label={feature.name} checked={isEnabled(feature.id)} onChange={() => toggleFeature(feature.id)} />
        </div>
      ))}
    </section>
  );
}
