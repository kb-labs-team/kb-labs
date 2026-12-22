import { UISwitch, UITooltip } from '@kb-labs/studio-ui-kit';
import { useFeatureFlags } from '@/hooks/use-feature-flags';
import { FEATURE_FLAGS } from '@/config/feature-flags';
import styles from '../pages/settings.module.css';

export function ExperimentalSettings() {
  const { isEnabled, toggleFeature } = useFeatureFlags();
  return (
    <section className={styles.section}>
      <h2>Feature switches</h2>
      <p>Optional diagnostics and in-progress controls stored on this device.</p>
      {Object.values(FEATURE_FLAGS).map((feature) => (
        <div key={feature.id} className={styles.row}>
          <div>
            <h3>{feature.name}</h3>
            <p>{feature.description}</p>
            {feature.details && (
              <UITooltip title={feature.details}>
                <span className={styles.help} tabIndex={0}>Learn more</span>
              </UITooltip>
            )}
          </div>
          <UISwitch
            aria-label={feature.name}
            checked={isEnabled(feature.id)}
            onChange={() => toggleFeature(feature.id)}
          />
        </div>
      ))}
    </section>
  );
}
