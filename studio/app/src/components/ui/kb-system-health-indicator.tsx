import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import { formatRelativeTime, UIBadge, UIButton, UIDivider, UIDropdown, UIIcon, UISpinIndicator } from '@kb-labs/studio-ui-kit';
import styles from './kb-system-health-indicator.module.css';

export interface SystemHealthData {
  status: 'healthy' | 'degraded' | 'down' | 'unknown';
  ready: boolean;
  reason?: string;
  pluginsMounted?: number;
  pluginsFailed?: number;
  registryRev?: number | null;
  registryGeneratedAt?: string | null;
  registryStale?: boolean;
  registryPartial?: boolean;
  redisEnabled?: boolean;
  redisHealthy?: boolean;
}

export interface KBSystemHealthIndicatorProps {
  health?: SystemHealthData;
  loading?: boolean;
  onClick?: () => void;
}

const STATUS_CONFIG = {
  healthy: {
    iconColor: 'success' as const,
    iconName: 'check-circle',
    labelKey: 'shell.systemHealth.status.healthy',
    defaultLabel: 'Healthy',
    badgeStatus: 'success' as const,
  },
  degraded: {
    iconColor: 'warning' as const,
    iconName: 'alert-triangle',
    labelKey: 'shell.systemHealth.status.degraded',
    defaultLabel: 'Degraded',
    badgeStatus: 'warning' as const,
  },
  down: {
    iconColor: 'error' as const,
    iconName: 'x-circle',
    labelKey: 'shell.systemHealth.status.down',
    defaultLabel: 'Down',
    badgeStatus: 'error' as const,
  },
  unknown: {
    iconColor: 'tertiary' as const,
    iconName: 'activity',
    labelKey: 'shell.systemHealth.status.unknown',
    defaultLabel: 'Unknown',
    badgeStatus: 'default' as const,
  },
} as const;

export function KBSystemHealthIndicator({
  health,
  loading = false,
  onClick,
}: KBSystemHealthIndicatorProps) {
  const { locale, t } = useLocale();
  const status = health?.status ?? 'unknown';
  const config = STATUS_CONFIG[status];
  const statusLabel = t(config.labelKey, undefined, config.defaultLabel);

  // Build dropdown content
  const dropdownContent = React.useMemo(() => {
    if (!health) {
      return (
        <div className={styles.dropdown}>
          <div className={styles.noDataText}>
            {t('shell.systemHealth.noData', undefined, 'No health data available')}
          </div>
        </div>
      );
    }

    return (
      <div className={styles.dropdown}>
        {/* Status */}
        <div className={styles.statusHeader}>
          <UIIcon name={config.iconName} size="lg" color={config.iconColor} />
          <strong className={styles.statusTitle}>
            {t('shell.systemHealth.title', { status: statusLabel }, 'System Status: {status}')}
          </strong>
        </div>
        {!health.ready && health.reason && (
          <div className={styles.reasonText}>
            {t('shell.systemHealth.reason', { reason: health.reason }, 'Reason: {reason}')}
          </div>
        )}

        <UIDivider className={styles.divider} />

        {/* Plugins */}
        {(health.pluginsMounted !== undefined || health.pluginsFailed !== undefined) && (
          <div className={styles.sectionRow}>
            <UIIcon name="package" size="base" className={styles.sectionIcon} />
            <div className={styles.sectionBody}>
              <div className={styles.sectionTitle}>
                {t('shell.systemHealth.pluginsMounted', { count: health.pluginsMounted ?? 0 }, 'Plugins: {count} mounted')}
              </div>
              {(health.pluginsFailed ?? 0) > 0 && (
                <div className={styles.errorMeta}>
                  {t('shell.systemHealth.pluginsFailed', { count: health.pluginsFailed ?? 0 }, '{count} failed')}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Registry */}
        {(health.registryRev !== undefined || health.registryGeneratedAt) && (
          <div className={styles.sectionRow}>
            <UIIcon name="database" size="base" className={styles.sectionIcon} />
            <div className={styles.sectionBody}>
              <div className={styles.sectionTitle}>
                {t(
                  'shell.systemHealth.registryRev',
                  { rev: health.registryRev ?? t('common.unknown', undefined, 'unknown') },
                  'Registry: rev #{rev}',
                )}
                {(() => {
                  const badges: string[] = [];
                  if (health.registryStale) {badges.push(t('shell.systemHealth.stale', undefined, 'stale'));}
                  if (health.registryPartial) {badges.push(t('shell.systemHealth.partial', undefined, 'partial'));}
                  return badges.length > 0 ? ` (${badges.join(', ')})` : '';
                })()}
              </div>
              <div className={styles.sectionMeta}>
                {t(
                  'shell.systemHealth.updated',
                  { time: formatRelativeTime(health.registryGeneratedAt, Date.now(), locale) },
                  'Updated {time}',
                )}
              </div>
            </div>
          </div>
        )}

        {/* Redis */}
        {health.redisEnabled !== undefined && (
          <div className={styles.sectionRowLast}>
            <UIIcon name="database" size="base" className={styles.sectionIcon} />
            <div className={styles.sectionBody}>
              <div className={styles.sectionTitle}>
                {health.redisEnabled
                  ? t('shell.systemHealth.redisEnabled', undefined, 'Redis: enabled')
                  : t('shell.systemHealth.redisDisabled', undefined, 'Redis: disabled')}
              </div>
              {health.redisEnabled && (
                <div
                  className={health.redisHealthy ? styles.successMeta : styles.errorMeta}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                >
                  <UIIcon name={health.redisHealthy ? 'check-circle' : 'x-circle'} size="xs" />
                  <span>
                    {health.redisHealthy
                      ? t('shell.systemHealth.redisHealthy', undefined, 'healthy')
                      : t('shell.systemHealth.redisUnhealthy', undefined, 'unhealthy')}
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }, [health, config, statusLabel, locale, t]);

  if (loading) {
    return (
      <UIButton
        variant="text"
        size="sm"
        icon={<UISpinIndicator size="small" tone="inherit" />}
        className={styles.loadingButton}
      >
        {t('shell.systemHealth.loading', undefined, 'Loading…')}
      </UIButton>
    );
  }

  // Show badge only if there are issues
  const showBadge =
    status === 'degraded' ||
    status === 'down' ||
    (health?.pluginsFailed ?? 0) > 0 ||
    health?.registryStale ||
    health?.registryPartial;

  const buttonElement = (
    <UIButton
      variant="text"
      onClick={onClick}
      icon={<UIIcon name={config.iconName} size="lg" color={config.iconColor} />}
      className={styles.triggerButton}
    >
      {t('shell.systemHealth.buttonLabel', undefined, 'System')}
    </UIButton>
  );

  return (
    <UIDropdown
      dropdownRender={() => dropdownContent}
      placement="bottomRight"
      trigger={['click']}
    >
      <span className={styles.triggerWrapper}>
        {showBadge ? (
          <UIBadge
            dot
            variant={config.badgeStatus}
            offset={[-2, 2]}
          >
            {buttonElement}
          </UIBadge>
        ) : (
          buttonElement
        )}
      </span>
    </UIDropdown>
  );
}
