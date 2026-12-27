import React, { useState } from 'react';
import {
  UIButton,
  UIIcon,
  useData,
  useMutateData,
  usePluginI18n,
  type StudioPanelProps,
} from '@kb-labs/sdk/studio';
import {
  formatBytes,
  formatRelativeTime,
  type OverviewPayload,
} from './types';
import { StatusDot, type StatusTone } from './ui-primitives';
import styles from './navigation-panel.module.css';

const DESTINATION_ICONS: Record<string, string> = {
  'ops.overview': 'DashboardOutlined',
  'ops.containers': 'DeploymentUnitOutlined',
  'ops.backups': 'DatabaseOutlined',
  'ops.endpoints': 'GlobalOutlined',
};

function hostTone(host: OverviewPayload['hosts'][number]): StatusTone {
  if (host.sourceStatus.status !== 'ok') { return 'error'; }
  if (host.rebootRequired || host.memory.usedPct >= 85 || host.disk.usedPct >= 80) { return 'warn'; }
  return 'ok';
}

function overallLabel(
  overall: OverviewPayload['overall'] | undefined,
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): { label: string; tone: StatusTone } {
  if (overall === 'critical') { return { label: t('status.critical', undefined, 'Critical'), tone: 'error' }; }
  if (overall === 'degraded') { return { label: t('status.degraded', undefined, 'Degraded'), tone: 'warn' }; }
  if (overall === 'ok') { return { label: t('status.healthy', undefined, 'Healthy'), tone: 'ok' }; }
  return { label: t('status.unknown', undefined, 'Unknown'), tone: 'neutral' };
}

export default function NavigationPanel({ pathname, destinations, navigate }: StudioPanelProps) {
  const { t } = usePluginI18n('@kb-labs/ops');
  const { data, refetch } = useData<OverviewPayload>('/v1/plugins/ops/overview', {
    retry: false,
    pollingMs: 30_000,
  });
  const collectMutation = useMutateData<{ mode: 'fast' | 'slow' }, unknown>('/v1/plugins/ops/collect', 'POST');
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const openIncidents = (data?.incidents ?? []).filter((inc) => inc.status === 'open');
  const criticalIncidents = openIncidents.filter((inc) => inc.severity === 'critical').length;
  const healthyEndpoints = (data?.endpoints ?? []).filter((ep) => ep.ok).length;
  const totalEndpoints = (data?.endpoints ?? []).length;
  const primaryBucket = data?.buckets[0];
  const overall = overallLabel(data?.overall, t);

  const onCollect = async () => {
    try {
      await collectMutation.mutateAsync({ mode: 'fast' });
      await refetch();
    } catch {
      await refetch();
    }
  };

  const renderMeta = (destId: string): React.ReactNode => {
    if (!data) { return null; }
    if (destId === 'ops.overview') {
      if (openIncidents.length === 0) { return null; }
      return (
        <span className={styles.metaRow}>
          <StatusDot
            tone={criticalIncidents > 0 ? 'error' : 'warn'}
            label={t('panel.openIncidents', { count: openIncidents.length }, `${openIncidents.length} open incidents`)}
          />
          <span
            className={styles.metaText}
            style={{ color: criticalIncidents > 0 ? 'var(--error)' : 'var(--warning)' }}
          >
            {openIncidents.length}
          </span>
        </span>
      );
    }
    if (destId === 'ops.containers') {
      const hasIssues = data.containers.unhealthy > 0 || data.containers.missing > 0;
      return (
        <span
          className={styles.metaText}
          style={{ color: hasIssues ? 'var(--error)' : 'var(--text-tertiary)' }}
        >
          {data.containers.healthy}/{data.containers.total}
        </span>
      );
    }
    if (destId === 'ops.backups') {
      if (!primaryBucket || primaryBucket.quotaPct === undefined) { return null; }
      const color =
        primaryBucket.thresholdState === 'critical'
          ? 'var(--error)'
          : primaryBucket.thresholdState === 'warn'
            ? 'var(--warning)'
            : 'var(--text-tertiary)';
      return (
        <span className={styles.metaText} style={{ color }}>
          {Math.round(primaryBucket.quotaPct)}%
        </span>
      );
    }
    if (destId === 'ops.endpoints') {
      if (totalEndpoints === 0) { return null; }
      const hasFail = healthyEndpoints < totalEndpoints;
      return (
        <span
          className={styles.metaText}
          style={{ color: hasFail ? 'var(--error)' : 'var(--text-tertiary)' }}
        >
          {healthyEndpoints}/{totalEndpoints}
        </span>
      );
    }
    return null;
  };

  return (
    <nav
      aria-label={t('panel.navAriaLabel', undefined, 'Ops navigation')}
      className={styles.nav}
    >
      <div className={styles.destList}>
        {destinations.map((dest) => {
          const isActive =
            pathname === dest.path ||
            (dest.id === 'ops.overview' && (pathname === '/p/ops' || pathname === '/p/ops/'));
          const isHovered = hoveredId === `nav:${dest.id}`;
          const iconName = DESTINATION_ICONS[dest.id] ?? 'DashboardOutlined';

          return (
            <button
              key={dest.id}
              type="button"
              aria-current={isActive ? 'page' : undefined}
              onClick={() => navigate(dest.id)}
              onMouseEnter={() => setHoveredId(`nav:${dest.id}`)}
              onMouseLeave={() => setHoveredId(null)}
              className={styles.destButton}
              style={{
                background: isActive ? 'var(--bg-tertiary)' : isHovered ? 'var(--bg-hover)' : 'transparent',
                color: isActive || isHovered ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontWeight: isActive ? 500 : 400,
              }}
            >
              <UIIcon
                name={iconName}
                className={styles.destIcon}
                style={{ color: isActive ? 'var(--text-primary)' : 'var(--text-tertiary)' }}
              />
              <span className={styles.truncate}>
                {dest.label}
              </span>
              {renderMeta(dest.id)}
            </button>
          );
        })}
      </div>

      {data && (
        <>
          <div className={styles.divider} />
          <div className={styles.scrollArea}>
            {data.hosts.length > 0 && (
              <section aria-label={t('panel.hosts', undefined, 'Hosts')}>
                <div className={styles.sectionLabel}>{t('panel.hosts', undefined, 'Hosts')}</div>
                {data.hosts.map((host) => {
                  const key = `host:${host.hostId}`;
                  const isHovered = hoveredId === key;
                  const tone = hostTone(host);
                  const hostLabel = host.label ?? host.hostId;
                  const isErr = host.sourceStatus.status !== 'ok';
                  return (
                    <button
                      key={host.hostId}
                      type="button"
                      onClick={() => navigate('ops.overview')}
                      onMouseEnter={() => setHoveredId(key)}
                      onMouseLeave={() => setHoveredId(null)}
                      className={styles.subItemButton}
                      style={{
                        background: isHovered ? 'var(--bg-hover)' : 'transparent',
                        color: isHovered ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      <StatusDot
                        tone={tone}
                        label={
                          isErr
                            ? t('panel.hostUnreachable', { host: hostLabel }, '{host} unreachable')
                            : host.rebootRequired
                              ? t('panel.hostRebootRequired', { host: hostLabel }, '{host} reboot required')
                              : t('panel.hostHealthy', { host: hostLabel }, '{host} healthy')
                        }
                      />
                      <span
                        title={host.hostname ? `${hostLabel} (${host.hostname})` : hostLabel}
                        className={styles.truncate}
                      >
                        {hostLabel}
                      </span>
                      <span
                        className={styles.metaText}
                        style={{ color: isErr ? 'var(--error)' : 'var(--text-tertiary)' }}
                      >
                        {isErr ? t('panel.errShort', undefined, 'err') : `${Math.round(host.memory.usedPct)}%`}
                      </span>
                    </button>
                  );
                })}
              </section>
            )}

            {data.buckets.length > 0 && (
              <section aria-label={t('panel.storage', undefined, 'Storage')} className={styles.subSection}>
                <div className={styles.sectionLabel}>{t('panel.storage', undefined, 'Storage')}</div>
                {data.buckets.map((bucket) => {
                  const key = `bucket:${bucket.bucketId}`;
                  const isHovered = hoveredId === key;
                  const bucketLabel = bucket.label ?? bucket.bucketId;
                  const tone: StatusTone =
                    bucket.thresholdState === 'critical'
                      ? 'error'
                      : bucket.thresholdState === 'warn'
                        ? 'warn'
                        : 'ok';
                  return (
                    <button
                      key={bucket.bucketId}
                      type="button"
                      onClick={() => navigate('ops.backups')}
                      onMouseEnter={() => setHoveredId(key)}
                      onMouseLeave={() => setHoveredId(null)}
                      className={styles.subItemButton}
                      style={{
                        background: isHovered ? 'var(--bg-hover)' : 'transparent',
                        color: isHovered ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      <StatusDot tone={tone} label={`${bucketLabel} ${bucket.thresholdState}`} />
                      <span
                        title={bucketLabel}
                        className={styles.truncate}
                      >
                        {bucketLabel}
                      </span>
                      <span
                        className={styles.metaText}
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        {formatBytes(bucket.usedBytes)}
                      </span>
                    </button>
                  );
                })}
              </section>
            )}

            {openIncidents.length > 0 && (
              <section aria-label={t('panel.attention', undefined, 'Attention')} className={styles.subSection}>
                <div className={styles.sectionLabel}>{t('panel.attention', undefined, 'Attention')}</div>
                <button
                  type="button"
                  onClick={() => navigate('ops.overview')}
                  onMouseEnter={() => setHoveredId('attention')}
                  onMouseLeave={() => setHoveredId(null)}
                  className={styles.attentionButton}
                  style={{
                    background: hoveredId === 'attention' ? 'var(--bg-hover)' : 'transparent',
                    color: criticalIncidents > 0 ? 'var(--error)' : 'var(--warning)',
                  }}
                >
                  <StatusDot
                    tone={criticalIncidents > 0 ? 'error' : 'warn'}
                    label={t('panel.activeIncidentsAria', undefined, 'Active incidents')}
                  />
                  <span className={styles.attentionLabel}>
                    {t(
                      'common.activeIncidents',
                      { count: openIncidents.length },
                      '{count, plural, =0 {No active incidents} one {# active incident} other {# active incidents}}',
                    )}
                  </span>
                </button>
              </section>
            )}
          </div>
        </>
      )}

      {!data && <div className={styles.spacer} />}

      <div className={styles.footer}>
        <div className={styles.status}>
          <StatusDot tone={overall.tone} label={overall.label} />
          <span className={styles.statusText}>
            {overall.label}
            {data?.checkedAt ? ` · ${formatRelativeTime(data.checkedAt, t)}` : ''}
          </span>
        </div>
        <UIButton
          variant="text"
          size="small"
          aria-label={t('common.collectNow', undefined, 'Collect now')}
          title={t('common.collectNow', undefined, 'Collect now')}
          disabled={collectMutation.isLoading}
          icon={<UIIcon name="SyncOutlined" spin={collectMutation.isLoading} className={styles.syncIcon} />}
          onClick={() => void onCollect()}
          className={styles.collectButton}
        />
      </div>
    </nav>
  );
}
