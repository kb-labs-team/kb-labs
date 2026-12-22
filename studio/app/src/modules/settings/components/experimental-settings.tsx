import { UISwitch, UITooltip } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { useFeatureFlags } from '@/hooks/use-feature-flags';
import { FEATURE_FLAGS } from '@/config/feature-flags';
import styles from '../pages/settings.module.css';

export function ExperimentalSettings() {
  const { t } = useLocale();
  const { isEnabled, toggleFeature } = useFeatureFlags();
  return (
    <section className={styles.section}>
      <h2>{t('settings.experimental.heading', undefined, 'Feature switches')}</h2>
      <p>{t('settings.experimental.description', undefined, 'Optional diagnostics and in-progress controls stored on this device.')}</p>
      {Object.values(FEATURE_FLAGS).map((feature) => (
        <div key={feature.id} className={styles.row}>
          <div>
            <h3>{feature.name}</h3>
            <p>{feature.description}</p>
            {feature.details && (
              <UITooltip title={feature.details}>
                <span className={styles.help} tabIndex={0}>
                  {t('settings.experimental.learnMore', undefined, 'Learn more')}
                </span>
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
