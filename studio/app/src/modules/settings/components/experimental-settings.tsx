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
      {Object.values(FEATURE_FLAGS).map((feature) => {
        const name = t(`settings.experimental.flags.${feature.id}.name`, undefined, feature.name);
        const description = t(`settings.experimental.flags.${feature.id}.description`, undefined, feature.description);
        const details = feature.details
          ? t(`settings.experimental.flags.${feature.id}.details`, undefined, feature.details)
          : undefined;
        return (
          <div key={feature.id} className={styles.row}>
            <div>
              <h3>{name}</h3>
              <p>{description}</p>
              {details && (
                <UITooltip title={details} trigger={['hover', 'focus', 'click']}>
                  <button type="button" className={styles.help}>
                    {t('settings.experimental.learnMore', undefined, 'Learn more')}
                  </button>
                </UITooltip>
              )}
            </div>
            <UISwitch
              aria-label={name}
              checked={isEnabled(feature.id)}
              onChange={() => toggleFeature(feature.id)}
            />
          </div>
        );
      })}
    </section>
  );
}
