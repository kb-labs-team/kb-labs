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

const DESTINATION_ICONS: Record<string, string> = {
  'ops.overview': 'DashboardOutlined',
  'ops.containers': 'DeploymentUnitOutlined',
  'ops.backups': 'DatabaseOutlined',
  'ops.endpoints': 'GlobalOutlined',
};

const SECTION_LABEL_STYLE: React.CSSProperties = {
  padding: '4px 10px',
  fontSize: 11,
  fontWeight: 500,
  lineHeight: '18px',
  letterSpacing: '0.04em',
  textTransform: 'uppercase',
  color: 'var(--text-tertiary)',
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
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
          <StatusDot
            tone={criticalIncidents > 0 ? 'error' : 'warn'}
            label={t('panel.openIncidents', { count: openIncidents.length }, `${openIncidents.length} open incidents`)}
          />
          <span
            style={{
              fontSize: 11,
              fontVariantNumeric: 'tabular-nums',
              color: criticalIncidents > 0 ? 'var(--error)' : 'var(--warning)',
            }}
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
          style={{
            fontSize: 11,
            fontVariantNumeric: 'tabular-nums',
            flexShrink: 0,
            color: hasIssues ? 'var(--error)' : 'var(--text-tertiary)',
          }}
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
        <span style={{ fontSize: 11, fontVariantNumeric: 'tabular-nums', flexShrink: 0, color }}>
          {Math.round(primaryBucket.quotaPct)}%
        </span>
      );
    }
    if (destId === 'ops.endpoints') {
      if (totalEndpoints === 0) { return null; }
      const hasFail = healthyEndpoints < totalEndpoints;
      return (
        <span
          style={{
            fontSize: 11,
            fontVariantNumeric: 'tabular-nums',
            flexShrink: 0,
            color: hasFail ? 'var(--error)' : 'var(--text-tertiary)',
          }}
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
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        minHeight: 0,
        boxSizing: 'border-box',
        paddingTop: 2,
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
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
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                width: '100%',
                height: 32,
                padding: '0 10px',
                border: 0,
                borderRadius: 6,
                background: isActive ? 'var(--bg-tertiary)' : isHovered ? 'var(--bg-hover)' : 'transparent',
                color: isActive || isHovered ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontSize: 13,
                lineHeight: '20px',
                fontWeight: isActive ? 500 : 400,
                textAlign: 'left',
                cursor: 'pointer',
                transition: 'background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out)',
              }}
            >
              <UIIcon
                name={iconName}
                style={{
                  fontSize: 15,
                  width: 16,
                  flexShrink: 0,
                  color: isActive ? 'var(--text-primary)' : 'var(--text-tertiary)',
                }}
              />
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {dest.label}
              </span>
              {renderMeta(dest.id)}
            </button>
          );
        })}
      </div>

      {data && (
        <>
          <div style={{ height: 1, background: 'var(--border-primary)', margin: '10px 4px' }} />
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', scrollbarWidth: 'thin' }}>
            {data.hosts.length > 0 && (
              <section aria-label={t('panel.hosts', undefined, 'Hosts')}>
                <div style={SECTION_LABEL_STYLE}>{t('panel.hosts', undefined, 'Hosts')}</div>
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
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        width: '100%',
                        height: 30,
                        padding: '0 10px',
                        border: 0,
                        borderRadius: 6,
                        background: isHovered ? 'var(--bg-hover)' : 'transparent',
                        color: isHovered ? 'var(--text-primary)' : 'var(--text-secondary)',
                        fontSize: 13,
                        textAlign: 'left',
                        cursor: 'pointer',
                        transition: 'background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out)',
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
                        style={{
                          flex: 1,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {hostLabel}
                      </span>
                      <span
                        style={{
                          fontSize: 11,
                          fontVariantNumeric: 'tabular-nums',
                          flexShrink: 0,
                          color: isErr ? 'var(--error)' : 'var(--text-tertiary)',
                        }}
                      >
                        {isErr ? t('panel.errShort', undefined, 'err') : `${Math.round(host.memory.usedPct)}%`}
                      </span>
                    </button>
                  );
                })}
              </section>
            )}

            {data.buckets.length > 0 && (
              <section aria-label={t('panel.storage', undefined, 'Storage')} style={{ marginTop: 12 }}>
                <div style={SECTION_LABEL_STYLE}>{t('panel.storage', undefined, 'Storage')}</div>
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
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        width: '100%',
                        height: 30,
                        padding: '0 10px',
                        border: 0,
                        borderRadius: 6,
                        background: isHovered ? 'var(--bg-hover)' : 'transparent',
                        color: isHovered ? 'var(--text-primary)' : 'var(--text-secondary)',
                        fontSize: 13,
                        textAlign: 'left',
                        cursor: 'pointer',
                        transition: 'background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out)',
                      }}
                    >
                      <StatusDot tone={tone} label={`${bucketLabel} ${bucket.thresholdState}`} />
                      <span
                        title={bucketLabel}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {bucketLabel}
                      </span>
                      <span
                        style={{
                          fontSize: 11,
                          fontVariantNumeric: 'tabular-nums',
                          flexShrink: 0,
                          color: 'var(--text-tertiary)',
                        }}
                      >
                        {formatBytes(bucket.usedBytes)}
                      </span>
                    </button>
                  );
                })}
              </section>
            )}

            {openIncidents.length > 0 && (
              <section aria-label={t('panel.attention', undefined, 'Attention')} style={{ marginTop: 12 }}>
                <div style={SECTION_LABEL_STYLE}>{t('panel.attention', undefined, 'Attention')}</div>
                <button
                  type="button"
                  onClick={() => navigate('ops.overview')}
                  onMouseEnter={() => setHoveredId('attention')}
                  onMouseLeave={() => setHoveredId(null)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    width: '100%',
                    height: 30,
                    padding: '0 10px',
                    border: 0,
                    borderRadius: 6,
                    background: hoveredId === 'attention' ? 'var(--bg-hover)' : 'transparent',
                    color: criticalIncidents > 0 ? 'var(--error)' : 'var(--warning)',
                    fontSize: 12,
                    fontWeight: 500,
                    textAlign: 'left',
                    cursor: 'pointer',
                    transition: 'background var(--motion-fast) var(--ease-out)',
                  }}
                >
                  <StatusDot
                    tone={criticalIncidents > 0 ? 'error' : 'warn'}
                    label={t('panel.activeIncidentsAria', undefined, 'Active incidents')}
                  />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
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

      {!data && <div style={{ flex: 1 }} />}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          borderTop: '1px solid var(--border-primary)',
          padding: '8px 6px 2px',
          marginTop: 8,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            minWidth: 0,
            fontSize: 12,
            color: 'var(--text-secondary)',
          }}
        >
          <StatusDot tone={overall.tone} label={overall.label} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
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
          icon={<UIIcon name="SyncOutlined" spin={collectMutation.isLoading} style={{ fontSize: 13 }} />}
          onClick={() => void onCollect()}
          style={{ width: 26, height: 26, padding: 0, flexShrink: 0, color: 'var(--text-tertiary)' }}
        />
      </div>
    </nav>
  );
}
