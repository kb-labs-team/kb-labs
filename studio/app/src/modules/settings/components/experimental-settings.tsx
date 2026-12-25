import { UISwitch } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { useFeatureFlags } from '@/hooks/use-feature-flags';
import { FEATURE_FLAGS } from '@/config/feature-flags';
import styles from '../pages/settings.module.css';

export function ExperimentalSettings() {
  const { t } = useLocale();
  const { isEnabled, toggleFeature } = useFeatureFlags();
  return (
    <section className={styles.panelSection}>
      <div className={styles.panelSectionHeader}>
        <h2>{t('settings.experimental.heading', undefined, 'Feature switches')}</h2>
        <p>{t('settings.experimental.description', undefined, 'Optional diagnostics and in-progress controls stored on this device.')}</p>
      </div>
      <div className={styles.panel}>
        {Object.values(FEATURE_FLAGS).map((feature) => {
          const name = t(`settings.experimental.flags.${feature.id}.name`, undefined, feature.name);
          const description = t(`settings.experimental.flags.${feature.id}.description`, undefined, feature.description);
          const details = feature.details
            ? t(`settings.experimental.flags.${feature.id}.details`, undefined, feature.details)
            : undefined;
          return (
            <div key={feature.id} className={styles.panelRow}>
              <div className={styles.panelRowContent}>
                <h3>{name}</h3>
                <p>{description}</p>
                {details && (
                  <p className={styles.panelRowNote}>{details}</p>
                )}
              </div>
              <div className={styles.panelRowControl}>
                <UISwitch
                  aria-label={name}
                  checked={isEnabled(feature.id)}
                  onChange={() => toggleFeature(feature.id)}
                />
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
