import * as React from 'react';
import { Activity, CheckCircle, AlertTriangle, XCircle, Database, Package } from 'lucide-react';
import { useLocale } from '@kb-labs/studio-hooks';
import { formatRelativeTime, UIBadge, UIButton, UIDivider, UIDropdown, UISpinIndicator } from '@kb-labs/studio-ui-kit';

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
    color: 'var(--success)',
    icon: CheckCircle,
    labelKey: 'shell.systemHealth.status.healthy',
    defaultLabel: 'Healthy',
    badgeStatus: 'success' as const,
  },
  degraded: {
    color: 'var(--warning)',
    icon: AlertTriangle,
    labelKey: 'shell.systemHealth.status.degraded',
    defaultLabel: 'Degraded',
    badgeStatus: 'warning' as const,
  },
  down: {
    color: 'var(--error)',
    icon: XCircle,
    labelKey: 'shell.systemHealth.status.down',
    defaultLabel: 'Down',
    badgeStatus: 'error' as const,
  },
  unknown: {
    color: 'var(--text-tertiary)',
    icon: Activity,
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
  const StatusIcon = config.icon;
  const statusLabel = t(config.labelKey, undefined, config.defaultLabel);

  // Build dropdown content
  const dropdownContent = React.useMemo(() => {
    if (!health) {
      return (
        <div style={{
          padding: '12px 16px',
          minWidth: 280,
          backgroundColor: 'var(--bg-primary)',
          borderRadius: 8,
          boxShadow: '0 2px 8px rgba(0, 0, 0, 0.15)',
        }}>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
            {t('shell.systemHealth.noData', undefined, 'No health data available')}
          </div>
        </div>
      );
    }

    return (
      <div style={{
        padding: '12px 16px',
        minWidth: 280,
        backgroundColor: 'var(--bg-primary)',
        borderRadius: 8,
        boxShadow: '0 2px 8px rgba(0, 0, 0, 0.15)',
      }}>
        {/* Status */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
          <StatusIcon size={18} color={config.color} />
          <strong style={{ fontSize: 14 }}>
            {t('shell.systemHealth.title', { status: statusLabel }, 'System Status: {status}')}
          </strong>
        </div>
        {!health.ready && health.reason && (
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 12, paddingLeft: 26 }}>
            {t('shell.systemHealth.reason', { reason: health.reason }, 'Reason: {reason}')}
          </div>
        )}

        <UIDivider style={{ margin: '12px 0' }} />

        {/* Plugins */}
        {(health.pluginsMounted !== undefined || health.pluginsFailed !== undefined) && (
          <>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 12 }}>
              <Package size={16} style={{ marginTop: 2, flexShrink: 0 }} />
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13 }}>
                  {t('shell.systemHealth.pluginsMounted', { count: health.pluginsMounted ?? 0 }, 'Plugins: {count} mounted')}
                </div>
                {(health.pluginsFailed ?? 0) > 0 && (
                  <div style={{ color: 'var(--error-text)', fontSize: 12, marginTop: 2 }}>
                    {t('shell.systemHealth.pluginsFailed', { count: health.pluginsFailed ?? 0 }, '{count} failed')}
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        {/* Registry */}
        {(health.registryRev !== undefined || health.registryGeneratedAt) && (
          <>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 12 }}>
              <Database size={16} style={{ marginTop: 2, flexShrink: 0 }} />
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13 }}>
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
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                  {t(
                    'shell.systemHealth.updated',
                    { time: formatRelativeTime(health.registryGeneratedAt, Date.now(), locale) },
                    'Updated {time}',
                  )}
                </div>
              </div>
            </div>
          </>
        )}

        {/* Redis */}
        {health.redisEnabled !== undefined && (
          <>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
              <Database size={16} style={{ marginTop: 2, flexShrink: 0 }} />
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13 }}>
                  {health.redisEnabled
                    ? t('shell.systemHealth.redisEnabled', undefined, 'Redis: enabled')
                    : t('shell.systemHealth.redisDisabled', undefined, 'Redis: disabled')}
                </div>
                {health.redisEnabled && (
                  <div style={{ fontSize: 12, color: health.redisHealthy ? 'var(--success-text)' : 'var(--error-text)', marginTop: 2 }}>
                    {health.redisHealthy
                      ? t('shell.systemHealth.redisHealthy', undefined, 'healthy ✓')
                      : t('shell.systemHealth.redisUnhealthy', undefined, 'unhealthy ✗')}
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    );
  }, [health, config, StatusIcon, statusLabel, locale, t]);

  if (loading) {
    return (
      <UIButton
        variant="text"
        size="small"
        icon={<UISpinIndicator size="small" tone="inherit" />}
        style={{ display: 'flex', alignItems: 'center', gap: 6 }}
      >
        {t('shell.systemHealth.loading', undefined, 'Loading...')}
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
      icon={<StatusIcon size={18} color={config.color} strokeWidth={2} />}
      style={{ display: 'flex', alignItems: 'center', gap: 4 }}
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
      <span style={{ display: 'inline-flex', alignItems: 'center' }}>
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
