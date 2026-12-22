import * as React from 'react';
import { Activity, CheckCircle, AlertTriangle, XCircle, Database, Package } from 'lucide-react';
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
    label: 'Healthy',
    badgeStatus: 'success' as const,
  },
  degraded: {
    color: 'var(--warning)',
    icon: AlertTriangle,
    label: 'Degraded',
    badgeStatus: 'warning' as const,
  },
  down: {
    color: 'var(--error)',
    icon: XCircle,
    label: 'Down',
    badgeStatus: 'error' as const,
  },
  unknown: {
    color: 'var(--text-tertiary)',
    icon: Activity,
    label: 'Unknown',
    badgeStatus: 'default' as const,
  },
} as const;

export function KBSystemHealthIndicator({
  health,
  loading = false,
  onClick,
}: KBSystemHealthIndicatorProps) {
  const status = health?.status ?? 'unknown';
  const config = STATUS_CONFIG[status];
  const StatusIcon = config.icon;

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
            No health data available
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
          <strong style={{ fontSize: 14 }}>System Status: {config.label}</strong>
        </div>
        {!health.ready && health.reason && (
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 12, paddingLeft: 26 }}>
            Reason: {health.reason}
          </div>
        )}

        <UIDivider style={{ margin: '12px 0' }} />

        {/* Plugins */}
        {(health.pluginsMounted !== undefined || health.pluginsFailed !== undefined) && (
          <>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 12 }}>
              <Package size={16} style={{ marginTop: 2, flexShrink: 0 }} />
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13 }}>Plugins: {health.pluginsMounted ?? 0} mounted</div>
                {(health.pluginsFailed ?? 0) > 0 && (
                  <div style={{ color: 'var(--error-text)', fontSize: 12, marginTop: 2 }}>
                    {health.pluginsFailed} failed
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
                  Registry: rev #{health.registryRev ?? 'unknown'}
                  {(() => {
                    const badges: string[] = [];
                    if (health.registryStale) {badges.push('stale');}
                    if (health.registryPartial) {badges.push('partial');}
                    return badges.length > 0 ? ` (${badges.join(', ')})` : '';
                  })()}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                  Updated {formatRelativeTime(health.registryGeneratedAt)}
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
                  Redis: {health.redisEnabled ? 'enabled' : 'disabled'}
                </div>
                {health.redisEnabled && (
                  <div style={{ fontSize: 12, color: health.redisHealthy ? 'var(--success-text)' : 'var(--error-text)', marginTop: 2 }}>
                    {health.redisHealthy ? 'healthy ✓' : 'unhealthy ✗'}
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    );
  }, [health, config, StatusIcon]);

  if (loading) {
    return (
      <UIButton
        variant="text"
        size="small"
        icon={<UISpinIndicator size="small" tone="inherit" />}
        style={{ display: 'flex', alignItems: 'center', gap: 6 }}
      >
        Loading...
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
      System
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
