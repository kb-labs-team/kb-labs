import React, { useMemo, useState } from 'react';
import {
  UIAlert,
  UIAreaChart,
  UIButton,
  UICol,
  UICopyButton,
  UIDescriptions,
  UIDescriptionsItem,
  UIDrawer,
  UIEmptyState,
  UIIcon,
  UILineChart,
  UIPage,
  UIPageHeader,
  UIProgress,
  UIRow,
  UISegmented,
  UISkeletonDashboard,
  UIStack,
  UITable,
  UITag,
  useData,
  useMutateData,
  useNavigation,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import {
  buildThrottledTickSet,
  formatBytes,
  formatDaysToQuota,
  formatEntityLabel,
  formatRelativeTime,
  formatShortDateTime,
  formatUptime,
  type ContainerRow,
  type IncidentRow,
  type OverviewPayload,
} from './types';
import {
  MetricBand,
  StatusDot,
  Surface,
  type MetricBandItem,
  type StatusTone,
} from './ui-primitives';
import styles from './overview-page.module.css';

function containerTone(row: ContainerRow): StatusTone {
  if (row.state !== 'running' || row.health === 'unhealthy') { return 'error'; }
  if (row.health === 'starting') { return 'warn'; }
  return 'ok';
}

function overallPhrase(
  overall: OverviewPayload['overall'],
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): { text: string; tone: StatusTone } {
  if (overall === 'critical') { return { text: t('status.critical', undefined, 'Critical'), tone: 'error' }; }
  if (overall === 'degraded') { return { text: t('status.degraded', undefined, 'Degraded'), tone: 'warn' }; }
  return { text: t('status.allHealthy', undefined, 'All systems healthy'), tone: 'ok' };
}

export default function OverviewPage() {
  const { t, locale } = usePluginI18n('@kb-labs/ops');
  const { data, isLoading, error, refetch } = useData<OverviewPayload>('/v1/plugins/ops/overview', { retry: false });
  const collectMutation = useMutateData<{ mode: 'fast' | 'slow' }, unknown>('/v1/plugins/ops/collect', 'POST');
  const { navigate } = useNavigation();
  const [incidentFilterChoice, setIncidentFilterChoice] = useState<'open' | 'all' | null>(null);
  const [selectedIncident, setSelectedIncident] = useState<IncidentRow | null>(null);

  const openIncidents = useMemo(
    () => (data?.incidents ?? []).filter((inc) => inc.status === 'open'),
    [data?.incidents],
  );
  const incidentFilter: 'open' | 'all' =
    incidentFilterChoice ?? (openIncidents.length > 0 ? 'open' : 'all');

  const onCollectNow = async () => {
    try {
      await collectMutation.mutateAsync({ mode: 'fast' });
    } catch {
      // Errors surface via the mutation state/UI; always refresh snapshot state.
    } finally {
      await refetch();
    }
  };

  if (isLoading) {
    return (
      <UIPage>
        <UIPageHeader title={t('overview.title', undefined, 'Ops Overview')} />
        <UISkeletonDashboard metrics={4} chart={false} tableRows={5} />
      </UIPage>
    );
  }

  if (error || !data) {
    return (
      <UIPage>
        <UIPageHeader title={t('overview.title', undefined, 'Ops Overview')} />
        <UIAlert
          variant="error"
          message={t('overview.unavailable', undefined, 'Ops data unavailable')}
          description={error?.message ?? t('overview.unavailableHint', undefined, 'Check the ops section in kb.config.jsonc and run kb ops run.')}
          action={<UIButton onClick={() => void refetch()}>{t('overview.retry', undefined, 'Retry')}</UIButton>}
        />
      </UIPage>
    );
  }

  const primaryBucket = data.buckets[0];
  const healthyEndpoints = data.endpoints.filter((e) => e.ok).length;
  const minTls = data.endpoints
    .map((e) => e.tlsDaysRemaining)
    .filter((d): d is number => d !== undefined)
    .sort((a, b) => a - b)[0];
  const statusInfo = overallPhrase(data.overall, t);

  const allContainers = data.hosts.flatMap((h) => h.containers);
  const topContainers = [...allContainers]
    .sort((a, b) => {
      const aBad = a.state !== 'running' || a.health === 'unhealthy' ? 1 : 0;
      const bBad = b.state !== 'running' || b.health === 'unhealthy' ? 1 : 0;
      if (aBad !== bBad) { return bBad - aBad; }
      const memDiff = (b.memUsageBytes ?? 0) - (a.memUsageBytes ?? 0);
      if (memDiff !== 0) { return memDiff; }
      return (b.cpuPct ?? 0) - (a.cpuPct ?? 0);
    })
    .slice(0, 6);

  const latestHostSnapshots = data.hosts
    .flatMap((h) => h.backup?.resticSnapshots ?? [])
    .sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  const latestSnapshot = latestHostSnapshots[0];
  const totalSnapshots = data.hosts.reduce((acc, h) => acc + (h.backup?.resticSnapshots?.length ?? 0), 0);

  const primaryHostId = data.hosts[0]?.hostId;
  const validHostSamples = data.hostHistory.filter(
    (snap) => snap.sourceStatus.status === 'ok' && (!primaryHostId || snap.hostId === primaryHostId),
  );
  const hostSampleTimes = validHostSamples.map((s) => Date.parse(s.collectedAt)).filter(Number.isFinite);
  const hostSpanMinutes =
    hostSampleTimes.length >= 2
      ? (Math.max(...hostSampleTimes) - Math.min(...hostSampleTimes)) / 60_000
      : 0;
  const showHostTrend = validHostSamples.length >= 4 && hostSpanMinutes >= 15;
  const hostChartData = showHostTrend
    ? validHostSamples.flatMap((snap) => [
        { time: formatShortDateTime(snap.collectedAt, locale), value: snap.memory.usedPct, metric: t('overview.chart.memoryPct', undefined, 'Memory %') },
        { time: formatShortDateTime(snap.collectedAt, locale), value: snap.disk.usedPct, metric: t('overview.chart.diskPct', undefined, 'Disk %') },
      ])
    : [];
  const hostTickSet = buildThrottledTickSet(
    validHostSamples.map((snap) => formatShortDateTime(snap.collectedAt, locale)),
    5,
  );

  const primaryBucketHistory = primaryBucket
    ? data.bucketHistory.filter((s) => s.bucketId === primaryBucket.bucketId)
    : [];
  const bucketSizes = primaryBucketHistory.map((s) => s.usedBytes);
  const bucketHasVariance =
    bucketSizes.length >= 3 && Math.max(...bucketSizes) - Math.min(...bucketSizes) > 0;
  const bucketChartData = bucketHasVariance
    ? primaryBucketHistory.map((sample) => ({
        time: formatShortDateTime(sample.collectedAt, locale),
        gb: Math.round((sample.usedBytes / 1_000_000_000) * 1000) / 1000,
      }))
    : [];
  const bucketTickSet = buildThrottledTickSet(
    bucketChartData.map((sample) => sample.time),
    5,
  );
  const bucketQuotaForecast = formatDaysToQuota(primaryBucket?.forecast?.daysToQuota, t);

  const filteredIncidents = incidentFilter === 'open' ? openIncidents : data.incidents;

  const translateSeverity = (sev: IncidentRow['severity']) => {
    if (sev === 'critical') { return t('severity.critical', undefined, 'critical'); }
    if (sev === 'warn') { return t('severity.warn', undefined, 'warn'); }
    return t('severity.info', undefined, 'info');
  };

  return (
    <UIPage>
      <UIPageHeader
        title={t('overview.title', undefined, 'Ops Overview')}
        description={
          <span className={styles.headerDescription}>
            <StatusDot tone={statusInfo.tone} label={statusInfo.text} />
            <span style={{ color: statusInfo.tone === 'ok' ? 'var(--text-secondary)' : statusInfo.tone === 'error' ? 'var(--error)' : 'var(--warning)' }}>
              {statusInfo.text}
            </span>
            <span aria-hidden="true">·</span>
            <span title={data.checkedAt}>
              {t('common.updatedAt', { time: formatRelativeTime(data.checkedAt, t) }, 'Updated {time}')}
            </span>
            <span aria-hidden="true">·</span>
            <span className={styles.tabular}>
              {t(
                'overview.summaryCounts',
                { hosts: data.hosts.length, containers: data.containers.total, endpoints: data.endpoints.length },
                '{hosts, plural, one {# host} other {# hosts}} · {containers, plural, one {# container} other {# containers}} · {endpoints, plural, one {# endpoint} other {# endpoints}}',
              )}
            </span>
          </span>
        }
        actions={
          <>
            <UIButton
              variant="default"
              icon={<UIIcon name="ReloadOutlined" />}
              onClick={() => void refetch()}
            >
              {t('common.refresh', undefined, 'Refresh')}
            </UIButton>
            <UIButton
              variant="primary"
              icon={<UIIcon name="SyncOutlined" spin={collectMutation.isLoading} />}
              onClick={() => void onCollectNow()}
              loading={collectMutation.isLoading}
            >
              {t('common.collectNow', undefined, 'Collect now')}
            </UIButton>
          </>
        }
      />

      <UIStack spacing={5} align="stretch">
        {openIncidents.length > 0 && (
          <UIAlert
            variant={data.overall === 'critical' ? 'error' : 'warning'}
            message={t(
              'common.activeIncidents',
              { count: openIncidents.length },
              '{count, plural, =0 {No active incidents} one {# active incident} other {# active incidents}}',
            )}
            description={openIncidents.slice(0, 3).map((i) => i.summary).join(' · ')}
          />
        )}

        {data.hosts.map((host, idx) => {
          const isOnline = host.sourceStatus.status === 'ok';
          const hostHealthy = host.containers.filter((c) => c.state === 'running' && (c.health === 'healthy' || c.health === 'none')).length;
          const hostRestarts = host.containers.reduce((acc, c) => acc + c.restartCount, 0);
          const hostStatusTone: StatusTone = isOnline ? 'ok' : 'error';
          const hostStatusText = isOnline
            ? t('status.online', undefined, 'online')
            : t('status.unreachable', undefined, 'unreachable');

          const items: MetricBandItem[] = [
            {
              key: 'cpu',
              label: t('overview.metric.cpuLoad', undefined, 'CPU load'),
              value: isOnline ? host.cpu.load1.toFixed(2) : '—',
              sub: isOnline
                ? t(
                    'overview.metric.cpuSub',
                    { cores: host.cpu.cores, load5: host.cpu.load5.toFixed(2), load15: host.cpu.load15.toFixed(2) },
                    '{cores} cores · {load5} / {load15}',
                  )
                : host.sourceStatus.error,
              tone: isOnline && host.cpu.load1 >= host.cpu.cores * 1.5 ? 'warn' : 'normal',
            },
            {
              key: 'memory',
              label: t('overview.metric.memory', undefined, 'Memory'),
              value: isOnline ? `${host.memory.usedPct}%` : '—',
              sub: isOnline ? `${formatBytes(host.memory.usedBytes)} / ${formatBytes(host.memory.totalBytes)}` : undefined,
              tone: host.memory.usedPct >= 90 ? 'error' : host.memory.usedPct >= 80 ? 'warn' : 'normal',
            },
            {
              key: 'disk',
              label: t('overview.metric.disk', { mount: host.disk.mount }, 'Disk ({mount})'),
              value: isOnline ? `${host.disk.usedPct}%` : '—',
              sub: isOnline
                ? host.disk.inodesPct !== undefined
                  ? t(
                      'overview.metric.diskSubInodes',
                      {
                        used: (host.disk.usedBytes / 1_000_000_000).toFixed(1),
                        total: (host.disk.totalBytes / 1_000_000_000).toFixed(1),
                        inodes: Math.round(host.disk.inodesPct),
                      },
                      '{used}/{total} GB · {inodes}% inodes',
                    )
                  : t(
                      'overview.metric.diskSub',
                      {
                        used: (host.disk.usedBytes / 1_000_000_000).toFixed(1),
                        total: (host.disk.totalBytes / 1_000_000_000).toFixed(1),
                      },
                      '{used}/{total} GB',
                    )
                : undefined,
              tone: host.disk.usedPct >= 90 ? 'error' : host.disk.usedPct >= 80 ? 'warn' : 'normal',
            },
            {
              key: 'containers',
              label: t('overview.metric.containers', undefined, 'Containers'),
              value: `${hostHealthy}/${host.containers.length}`,
              sub: t('overview.metric.restarts', { count: hostRestarts }, '{count, plural, one {# restart} other {# restarts}}'),
              tone: hostHealthy < host.containers.length ? 'error' : 'normal',
              onClick: () => navigate('/p/ops/containers'),
            },
          ];

          if (idx === 0 && primaryBucket) {
            items.push({
              key: 'backups',
              label: t('overview.metric.s3Backups', undefined, 'S3 backups'),
              value: formatBytes(primaryBucket.usedBytes),
              sub: primaryBucket.quotaPct !== undefined
                ? totalSnapshots > 0
                  ? t(
                      'overview.metric.s3QuotaSubSnaps',
                      {
                        pct: primaryBucket.quotaPct.toFixed(1),
                        quota: formatBytes(primaryBucket.quotaBytes),
                        snaps: totalSnapshots,
                      },
                      '{pct}% of {quota} · {snaps} snaps',
                    )
                  : t(
                      'overview.metric.s3QuotaSub',
                      {
                        pct: primaryBucket.quotaPct.toFixed(1),
                        quota: formatBytes(primaryBucket.quotaBytes),
                      },
                      '{pct}% of {quota}',
                    )
                : t(
                    'overview.metric.s3ObjectsSub',
                    { count: primaryBucket.objectCount },
                    '{count, plural, one {# object} other {# objects}}',
                  ),
              tone:
                primaryBucket.thresholdState === 'critical'
                  ? 'error'
                  : primaryBucket.thresholdState === 'warn'
                    ? 'warn'
                    : 'normal',
              onClick: () => navigate('/p/ops/backups'),
            });
          }

          if (idx === 0 && data.endpoints.length > 0) {
            items.push({
              key: 'endpoints',
              label: t('overview.metric.endpoints', undefined, 'Endpoints'),
              value: `${healthyEndpoints}/${data.endpoints.length}`,
              sub: minTls !== undefined
                ? t('overview.metric.minTls', { days: minTls }, 'min TLS {days}d')
                : t('status.reachable', undefined, 'reachable'),
              tone:
                healthyEndpoints < data.endpoints.length
                  ? 'error'
                  : minTls !== undefined && minTls <= 14
                    ? 'warn'
                    : 'normal',
              onClick: () => navigate('/p/ops/endpoints'),
            });
          }

          return (
            <Surface
              key={host.hostId}
              title={
                <span className={styles.hostTitle}>
                  <span>{host.label ?? host.hostId}</span>
                  {host.hostname && (
                    <span className={styles.hostName}>
                      {host.hostname}
                    </span>
                  )}
                  <span className={styles.hostStatus} style={{ color: isOnline ? 'var(--text-secondary)' : 'var(--error)' }}>
                    <StatusDot tone={hostStatusTone} label={hostStatusText} />
                    {hostStatusText}
                  </span>
                  {host.rebootRequired && <UITag variant="warning">{t('status.rebootRequired', undefined, 'Reboot required')}</UITag>}
                </span>
              }
              extra={
                host.uptimeSec !== undefined ? (
                  <span className={styles.uptimeText}>
                    {t('common.uptime', { time: formatUptime(host.uptimeSec, t) }, 'Uptime {time}')}
                  </span>
                ) : undefined
              }
            >
              <MetricBand items={items} />
              {host.systemd && host.systemd.length > 0 && (
                <div className={styles.systemdStrip}>
                  <span className={styles.systemdLabel}>
                    {t('overview.systemd', undefined, 'Systemd')}
                  </span>
                  {host.systemd.map((unit) => {
                    const ok = unit.activeState === 'active';
                    return (
                      <span
                        key={unit.unit}
                        title={`${unit.unit}: ${unit.activeState} (${unit.subState})`}
                        className={styles.systemdUnit}
                      >
                        <StatusDot tone={ok ? 'ok' : 'error'} label={`${unit.unit} ${unit.activeState}`} />
                        <span className={styles.systemdName}>{unit.unit}</span>
                        <span style={{ color: ok ? 'var(--text-tertiary)' : 'var(--error)' }}>{unit.activeState}</span>
                      </span>
                    );
                  })}
                </div>
              )}
            </Surface>
          );
        })}

        <UIRow gutter={[16, 16]}>
          <UICol xs={24} lg={12}>
            <Surface
              title={t('overview.workloads.title', undefined, 'Workloads & Resources')}
              extra={
                <UIButton
                  variant="link"
                  size="small"
                  className={styles.surfaceLink}
                  onClick={() => navigate('/p/ops/containers')}
                >
                  {t('overview.workloads.allContainers', undefined, 'All containers')}
                </UIButton>
              }
              style={{ height: '100%' }}
            >
              {topContainers.length === 0 ? (
                <UIEmptyState
                  title={t('overview.workloads.emptyTitle', undefined, 'No containers discovered')}
                  description={t('overview.workloads.emptyDescription', undefined, 'Run a collection to discover Docker workloads.')}
                />
              ) : (
                <div>
                  <div className={styles.workloadsHeader}>
                    <span>{t('overview.workloads.colContainer', undefined, 'Container')}</span>
                    <span className={styles.rightHeader}>{t('overview.workloads.colCpu', undefined, 'CPU')}</span>
                    <span className={styles.rightHeader}>{t('overview.workloads.colMemory', undefined, 'Memory')}</span>
                  </div>
                  {topContainers.map((row) => {
                    const tone = containerTone(row);
                    return (
                      <div
                        key={`${row.hostId}:${row.runtime}:${row.name}`}
                        className={styles.workloadsRow}
                      >
                        <div className={styles.workloadIdentity}>
                          <StatusDot tone={tone} label={`${row.name}: ${row.state}`} />
                          <span
                            title={`${row.name} (${row.image})`}
                            className={styles.workloadName}
                            style={{ color: tone === 'error' ? 'var(--error)' : 'var(--text-primary)' }}
                          >
                            {row.name}
                          </span>
                          {row.runtime === 'rootless' && (
                            <span className={styles.rootlessTag}>
                              rootless
                            </span>
                          )}
                        </div>
                        <span className={styles.rightMetric}>
                          {row.cpuPct !== undefined ? `${row.cpuPct}%` : '—'}
                        </span>
                        <span className={styles.rightMetric}>
                          {row.memUsageBytes !== undefined ? formatBytes(row.memUsageBytes) : '—'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className={styles.chartSection}>
                {showHostTrend ? (
                  <UILineChart
                    data={hostChartData}
                    xField="time"
                    yField="value"
                    colorField="metric"
                    height={170}
                    axis={{
                      x: {
                        tick: false,
                        labelAutoRotate: false,
                        labelAutoHide: true,
                        labelFormatter: (value: string) => (hostTickSet.has(value) ? value : ''),
                      },
                      y: {
                        labelFormatter: (value: number) => `${value}%`,
                      },
                    }}
                  />
                ) : (
                  <div className={styles.mutedHint}>
                    {t(
                      'overview.workloads.trendHint',
                      { count: validHostSamples.length },
                      '{count, plural, one {Historical trend builds automatically as snapshots accumulate (# recorded)} other {Historical trend builds automatically as snapshots accumulate (# recorded)}}',
                    )}
                  </div>
                )}
              </div>
            </Surface>
          </UICol>

          <UICol xs={24} lg={12}>
            <Surface title={t('overview.backupsEndpoints.title', undefined, 'Backups & Endpoints')} style={{ height: '100%' }}>
              <div>
                <div className={styles.sectionHeader}>
                  <span className={styles.sectionTitle}>
                    {t('overview.backups.sectionTitle', undefined, 'S3 backup storage')}
                  </span>
                  <UIButton
                    variant="link"
                    size="small"
                    className={styles.surfaceLink}
                    onClick={() => navigate('/p/ops/backups')}
                  >
                    {t('overview.backups.link', undefined, 'Backups & S3')}
                  </UIButton>
                </div>
                {primaryBucket ? (
                  <div className={styles.bucketStack}>
                    <div className={styles.bucketSummaryRow}>
                      <span className={styles.bucketLabel}>
                        {primaryBucket.label ?? primaryBucket.bucketId}
                      </span>
                      <span className={styles.bucketUsage}>
                        <strong>{formatBytes(primaryBucket.usedBytes)}</strong>
                        {primaryBucket.quotaBytes ? (
                          <span className={styles.bucketQuota}> / {formatBytes(primaryBucket.quotaBytes)}</span>
                        ) : null}
                        {primaryBucket.quotaPct !== undefined ? (
                          <span className={styles.bucketPct}> · {primaryBucket.quotaPct.toFixed(1)}%</span>
                        ) : null}
                      </span>
                    </div>
                    {primaryBucket.quotaPct !== undefined && (
                      <UIProgress
                        size="small"
                        showInfo={false}
                        className={styles.zeroMargin}
                        percent={Math.min(100, Math.round(primaryBucket.quotaPct))}
                        status={primaryBucket.thresholdState === 'critical' ? 'exception' : 'normal'}
                      />
                    )}
                    <div className={styles.bucketMeta}>
                      {t(
                        'overview.backups.meta',
                        { objects: primaryBucket.objectCount, versioning: primaryBucket.versioning },
                        '{objects, plural, one {# object} other {# objects}} · versioning {versioning}',
                      )}
                      {latestSnapshot
                        ? t(
                            'overview.backups.latestRestic',
                            { time: formatRelativeTime(latestSnapshot.time, t) },
                            ' · latest Restic {time}',
                          )
                        : ''}
                      {bucketQuotaForecast
                        ? bucketQuotaForecast.stable
                          ? t(
                              'overview.backups.forecastCapped',
                              { horizon: bucketQuotaForecast.value, status: t('common.stable', undefined, 'Stable') },
                              ' · {horizon} to quota ({status})',
                            )
                          : t(
                              'overview.backups.forecast',
                              { days: primaryBucket.forecast?.daysToQuota ?? 0, rate: primaryBucket.forecast?.mbPerDay ?? 0 },
                              ' · ~{days}d to quota ({rate} MB/d)',
                            )
                        : ''}
                    </div>
                    {bucketChartData.length > 0 && (
                      <div className={styles.chartWrap}>
                        <UIAreaChart
                          data={bucketChartData}
                          xField="time"
                          yField="gb"
                          height={130}
                          axis={{
                            x: {
                              tick: false,
                              labelAutoRotate: false,
                              labelAutoHide: true,
                              labelFormatter: (value: string) => (bucketTickSet.has(value) ? value : ''),
                            },
                            y: {
                              title: 'GB',
                              labelFormatter: (value: number) => `${value.toFixed(2)} GB`,
                            },
                          }}
                        />
                      </div>
                    )}
                  </div>
                ) : (
                  <div className={styles.mutedHint}>
                    {t('overview.backups.empty', undefined, 'No S3 buckets configured.')}
                  </div>
                )}
              </div>

              <div className={styles.sectionRule} />

              <div>
                <div className={styles.sectionHeaderTight}>
                  <span className={styles.sectionTitle}>
                    {t('overview.endpoints.sectionTitle', undefined, 'Endpoints & TLS')}
                  </span>
                  <UIButton
                    variant="link"
                    size="small"
                    className={styles.surfaceLink}
                    onClick={() => navigate('/p/ops/endpoints')}
                  >
                    {t('overview.endpoints.link', undefined, 'Endpoints & TLS')}
                  </UIButton>
                </div>
                {data.endpoints.length === 0 ? (
                  <div className={styles.mutedHint}>
                    {t('overview.endpoints.empty', undefined, 'No endpoints configured.')}
                  </div>
                ) : (
                  data.endpoints.map((ep) => {
                    const tlsWarn = ep.tlsDaysRemaining !== undefined && ep.tlsDaysRemaining <= 14;
                    const tlsErr = ep.tlsDaysRemaining !== undefined && ep.tlsDaysRemaining <= 5;
                    const epHost = (() => {
                      try { return new URL(ep.url).host; } catch { return ep.url; }
                    })();
                    return (
                      <div
                        key={ep.endpointId}
                        className={styles.endpointRow}
                      >
                        <div className={styles.endpointIdentity}>
                          <StatusDot
                            tone={ep.ok ? 'ok' : 'error'}
                            label={ep.ok ? t('status.reachable', undefined, 'reachable') : t('status.error', undefined, 'error')}
                          />
                          <span
                            title={ep.url}
                            className={styles.endpointLabel}
                            style={{ color: ep.ok ? 'var(--text-primary)' : 'var(--error)' }}
                          >
                            {ep.label ?? epHost}
                          </span>
                        </div>
                        <span className={styles.endpointCode} style={{ color: ep.ok ? 'var(--text-tertiary)' : 'var(--error)' }}>
                          {ep.statusCode !== undefined
                            ? t('common.httpCode', { code: ep.statusCode }, 'HTTP {code}')
                            : t('common.errorBadge', undefined, 'ERR')}
                        </span>
                        <span className={styles.endpointMetric}>
                          {ep.latencyMs !== undefined ? t('common.ms', { value: ep.latencyMs }, '{value} ms') : '—'}
                        </span>
                        <span
                          className={styles.endpointTls}
                          style={{ color: tlsErr ? 'var(--error)' : tlsWarn ? 'var(--warning)' : 'var(--text-secondary)' }}
                        >
                          {ep.tlsDaysRemaining !== undefined ? t('common.daysShort', { count: ep.tlsDaysRemaining }, '{count}d') : '—'}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </Surface>
          </UICol>
        </UIRow>

        <Surface
          title={t('overview.incidents.title', undefined, 'Incidents')}
          subtitle={
            openIncidents.length === 0
              ? t('overview.incidents.subtitleNone', undefined, 'No open incidents')
              : t('overview.incidents.subtitleOpen', { count: openIncidents.length }, '{count} open')
          }
          extra={
            <UISegmented
              size="small"
              value={incidentFilter}
              onChange={(val) => setIncidentFilterChoice(val as 'open' | 'all')}
              options={[
                { label: t('overview.incidents.filterOpen', { count: openIncidents.length }, 'Open ({count})'), value: 'open' },
                { label: t('overview.incidents.filterAll', { count: data.incidents.length }, 'All ({count})'), value: 'all' },
              ]}
            />
          }
          noPadding
        >
          <UITable<IncidentRow>
            ariaLabel={t('overview.incidents.ariaLabel', undefined, 'Ops incidents')}
            dataSource={filteredIncidents}
            rowKey="id"
            tableLayout="fixed"
            pagination={filteredIncidents.length > 10 ? { pageSize: 10 } : false}
            onRow={(row) => ({
              onClick: () => setSelectedIncident(row),
            })}
            mobileCardRender={(row) => {
              const sevLabel = translateSeverity(row.severity);
              const { name } = formatEntityLabel(row.entityId);
              return (
                <div className="kb-ops-mobile-card">
                  <div className="kb-ops-mobile-card-row">
                    {row.status === 'resolved' ? (
                      <span className={styles.resolvedSeverity}>
                        <StatusDot tone="neutral" label={t('incident.ariaResolved', { severity: sevLabel }, '{severity} (resolved)')} />
                        {sevLabel}
                      </span>
                    ) : row.severity === 'critical' ? (
                      <UITag variant="error">{sevLabel}</UITag>
                    ) : row.severity === 'warn' ? (
                      <UITag variant="warning">{sevLabel}</UITag>
                    ) : (
                      <UITag variant="info">{sevLabel}</UITag>
                    )}
                    {row.status === 'open' ? (
                      <UITag variant="warning">{t('incident.status.open', undefined, 'open')}</UITag>
                    ) : (
                      <span className={styles.resolvedStatus}>{t('incident.status.resolved', undefined, 'resolved')}</span>
                    )}
                  </div>
                  <div className={styles.mobileEntity}>
                    {name}
                  </div>
                  <div className={`kb-ops-incident-summary ${styles.incidentSummaryText}`}>
                    {row.summary}
                  </div>
                  <div className="kb-ops-mobile-card-meta">
                    <span>{formatShortDateTime(row.openedAt, locale)} ({formatRelativeTime(row.openedAt, t)})</span>
                  </div>
                </div>
              );
            }}
            columns={[
              {
                key: 'severity',
                title: t('overview.incidents.colSeverity', undefined, 'Severity'),
                dataIndex: 'severity',
                width: 108,
                render: (_: unknown, row) => {
                  const sev = row.severity;
                  const sevLabel = translateSeverity(sev);
                  if (row.status === 'resolved') {
                    return (
                      <span className={styles.resolvedSeverity}>
                        <StatusDot tone="neutral" label={t('incident.ariaResolved', { severity: sevLabel }, '{severity} (resolved)')} />
                        {sevLabel}
                      </span>
                    );
                  }
                  if (sev === 'critical') { return <UITag variant="error">{sevLabel}</UITag>; }
                  if (sev === 'warn') { return <UITag variant="warning">{sevLabel}</UITag>; }
                  return <UITag variant="info">{sevLabel}</UITag>;
                },
              },
              {
                key: 'entityId',
                title: t('overview.incidents.colEntity', undefined, 'Entity'),
                dataIndex: 'entityId',
                width: 170,
                responsive: ['lg'],
                render: (val: unknown) => {
                  const { scope, name } = formatEntityLabel(String(val));
                  return (
                    <div className={styles.entityCell}>
                      <div className={`kb-ops-table-ellipsis ${styles.entityName}`} title={String(val)}>
                        {name}
                      </div>
                      {scope && <div className={styles.entityScope}>{scope}</div>}
                    </div>
                  );
                },
              },
              {
                key: 'summary',
                title: t('overview.incidents.colSummary', undefined, 'Summary'),
                dataIndex: 'summary',
                render: (val: unknown, row) => (
                  <button
                    type="button"
                    aria-label={t('overview.incidents.inspectAria', undefined, 'Inspect incident details')}
                    onClick={(event) => {
                      event.stopPropagation();
                      setSelectedIncident(row);
                    }}
                    className={styles.inspectButton}
                  >
                    <span className={`kb-ops-incident-summary ${styles.incidentSummaryLight}`}>
                      {String(val)}
                    </span>
                  </button>
                ),
              },
              {
                key: 'status',
                title: t('overview.incidents.colStatus', undefined, 'Status'),
                dataIndex: 'status',
                width: 92,
                render: (val: unknown) =>
                  val === 'open' ? (
                    <UITag variant="warning">{t('incident.status.open', undefined, 'open')}</UITag>
                  ) : (
                    <span className={styles.resolvedStatus}>{t('incident.status.resolved', undefined, 'resolved')}</span>
                  ),
              },
              {
                key: 'openedAt',
                title: t('overview.incidents.colOpened', undefined, 'Opened'),
                dataIndex: 'openedAt',
                width: 165,
                responsive: ['md'],
                render: (val: unknown) => {
                  const iso = String(val);
                  return (
                    <span
                      title={iso}
                      className={`kb-ops-table-ellipsis ${styles.openedText}`}
                    >
                      {formatShortDateTime(iso, locale)}{' '}
                      <span className={styles.mutedInline}>({formatRelativeTime(iso, t)})</span>
                    </span>
                  );
                },
              },
            ]}
          />
        </Surface>
      </UIStack>

      <UIDrawer
        open={Boolean(selectedIncident)}
        title={t('overview.incidents.drawerTitle', undefined, 'Incident details')}
        width={520}
        mobileBottomSheet
        onClose={() => setSelectedIncident(null)}
      >
        {selectedIncident && (
          <UIStack spacing={4} align="stretch">
            <div className={styles.drawerBadges}>
              {selectedIncident.severity === 'critical' ? (
                <UITag variant="error">{translateSeverity(selectedIncident.severity)}</UITag>
              ) : selectedIncident.severity === 'warn' ? (
                <UITag variant="warning">{translateSeverity(selectedIncident.severity)}</UITag>
              ) : (
                <UITag variant="info">{translateSeverity(selectedIncident.severity)}</UITag>
              )}
              {selectedIncident.status === 'open' ? (
                <UITag variant="warning">{t('incident.status.open', undefined, 'open')}</UITag>
              ) : (
                <UITag>{t('incident.status.resolved', undefined, 'resolved')}</UITag>
              )}
            </div>
            <UIDescriptions column={1} size="small" bordered wrapValues>
              <UIDescriptionsItem label={t('overview.incidents.fieldEntity', undefined, 'Entity')}>
                <span className={styles.drawerEntity}>
                  <span className={styles.drawerMonoWrap}>{selectedIncident.entityId}</span>
                  <UICopyButton value={selectedIncident.entityId} size="small" aria-label={t('common.copy', undefined, 'Copy')} />
                </span>
              </UIDescriptionsItem>
              <UIDescriptionsItem label={t('overview.incidents.fieldKind', undefined, 'Kind')}>
                <span className={styles.drawerMono}>{selectedIncident.kind}</span>
              </UIDescriptionsItem>
              <UIDescriptionsItem label={t('overview.incidents.fieldSummary', undefined, 'Summary')}>
                <span className={styles.drawerPreWrap}>{selectedIncident.summary}</span>
              </UIDescriptionsItem>
              <UIDescriptionsItem label={t('overview.incidents.fieldOpened', undefined, 'Opened')}>
                <span className={styles.tabular}>
                  {formatShortDateTime(selectedIncident.openedAt, locale)} ({formatRelativeTime(selectedIncident.openedAt, t)})
                </span>
              </UIDescriptionsItem>
              <UIDescriptionsItem label={t('overview.incidents.fieldLastSeen', undefined, 'Last seen')}>
                <span className={styles.tabular}>
                  {formatShortDateTime(selectedIncident.lastSeenAt, locale)} ({formatRelativeTime(selectedIncident.lastSeenAt, t)})
                </span>
              </UIDescriptionsItem>
              {selectedIncident.resolvedAt && (
                <UIDescriptionsItem label={t('overview.incidents.fieldResolved', undefined, 'Resolved')}>
                  <span className={styles.tabular}>
                    {formatShortDateTime(selectedIncident.resolvedAt, locale)} ({formatRelativeTime(selectedIncident.resolvedAt, t)})
                  </span>
                </UIDescriptionsItem>
              )}
            </UIDescriptions>
          </UIStack>
        )}
      </UIDrawer>
    </UIPage>
  );
}
