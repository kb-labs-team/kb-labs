import React, { useMemo, useState } from 'react';
import {
  UIAlert,
  UIAreaChart,
  UIButton,
  UICol,
  UIEmptyState,
  UIIcon,
  UILineChart,
  UIPage,
  UIPageHeader,
  UIProgress,
  UIRow,
  UISegmented,
  UISkeleton,
  UIStack,
  UITable,
  UITag,
  useData,
  useMutateData,
  useNavigation,
} from '@kb-labs/sdk/studio';
import {
  formatBytes,
  formatEntityLabel,
  formatRelativeTime,
  formatShortDateTime,
  formatUptime,
  type ContainerRow,
  type IncidentRow,
  type OverviewPayload,
} from './types';
import {
  MONO_FONT,
  MetricBand,
  StatusDot,
  Surface,
  type MetricBandItem,
  type StatusTone,
} from './ui-primitives';

function containerTone(row: ContainerRow): StatusTone {
  if (row.state !== 'running' || row.health === 'unhealthy') { return 'error'; }
  if (row.health === 'starting') { return 'warn'; }
  return 'ok';
}

function overallPhrase(overall: OverviewPayload['overall']): { text: string; tone: StatusTone } {
  if (overall === 'critical') { return { text: 'Critical', tone: 'error' }; }
  if (overall === 'degraded') { return { text: 'Degraded', tone: 'warn' }; }
  return { text: 'All systems healthy', tone: 'ok' };
}

export default function OverviewPage() {
  const { data, isLoading, error, refetch } = useData<OverviewPayload>('/v1/plugins/ops/overview', { retry: false });
  const collectMutation = useMutateData<{ mode: 'fast' | 'slow' }, unknown>('/v1/plugins/ops/collect', 'POST');
  const { navigate } = useNavigation();
  const [incidentFilterChoice, setIncidentFilterChoice] = useState<'open' | 'all' | null>(null);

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
      <UIPage width="full">
        <UIPageHeader title="Ops Overview" />
        <UISkeleton active lines={6} />
      </UIPage>
    );
  }

  if (error || !data) {
    return (
      <UIPage width="full">
        <UIPageHeader title="Ops Overview" />
        <UIAlert
          variant="error"
          message="Ops data unavailable"
          description={error?.message ?? 'Check the ops section in kb.config.jsonc and run kb ops collect.'}
          action={<UIButton onClick={() => void refetch()}>Retry</UIButton>}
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
  const statusInfo = overallPhrase(data.overall);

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
        { time: formatShortDateTime(snap.collectedAt), value: snap.memory.usedPct, metric: 'Memory %' },
        { time: formatShortDateTime(snap.collectedAt), value: snap.disk.usedPct, metric: 'Disk %' },
      ])
    : [];

  const primaryBucketHistory = primaryBucket
    ? data.bucketHistory.filter((s) => s.bucketId === primaryBucket.bucketId)
    : [];
  const bucketSizes = primaryBucketHistory.map((s) => s.usedBytes);
  const bucketHasVariance =
    bucketSizes.length >= 3 && Math.max(...bucketSizes) - Math.min(...bucketSizes) > 0;
  const bucketChartData = bucketHasVariance
    ? primaryBucketHistory.map((sample) => ({
        time: formatShortDateTime(sample.collectedAt),
        gb: Math.round((sample.usedBytes / 1_000_000_000) * 1000) / 1000,
      }))
    : [];

  const filteredIncidents = incidentFilter === 'open' ? openIncidents : data.incidents;

  return (
    <UIPage width="full">
      <UIPageHeader
        title="Ops Overview"
        description={
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              fontSize: 13,
              color: 'var(--text-secondary)',
            }}
          >
            <StatusDot tone={statusInfo.tone} label={statusInfo.text} />
            <span style={{ color: statusInfo.tone === 'ok' ? 'var(--text-secondary)' : statusInfo.tone === 'error' ? 'var(--error)' : 'var(--warning)' }}>
              {statusInfo.text}
            </span>
            <span aria-hidden="true">·</span>
            <span title={data.checkedAt}>Updated {formatRelativeTime(data.checkedAt)}</span>
            <span aria-hidden="true">·</span>
            <span style={{ fontVariantNumeric: 'tabular-nums' }}>
              {data.hosts.length} host{data.hosts.length === 1 ? '' : 's'} · {data.containers.total} containers · {data.endpoints.length} endpoints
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
              Refresh
            </UIButton>
            <UIButton
              variant="primary"
              icon={<UIIcon name="SyncOutlined" spin={collectMutation.isLoading} />}
              onClick={() => void onCollectNow()}
              loading={collectMutation.isLoading}
            >
              Collect now
            </UIButton>
          </>
        }
      />

      <UIStack spacing={5} align="stretch">
        {openIncidents.length > 0 && (
          <UIAlert
            variant={data.overall === 'critical' ? 'error' : 'warning'}
            message={`${openIncidents.length} active incident${openIncidents.length === 1 ? '' : 's'}`}
            description={openIncidents.slice(0, 3).map((i) => i.summary).join(' · ')}
          />
        )}

        {data.hosts.map((host, idx) => {
          const isOnline = host.sourceStatus.status === 'ok';
          const hostHealthy = host.containers.filter((c) => c.state === 'running' && (c.health === 'healthy' || c.health === 'none')).length;
          const hostRestarts = host.containers.reduce((acc, c) => acc + c.restartCount, 0);
          const hostStatusTone: StatusTone = isOnline ? 'ok' : 'error';

          const items: MetricBandItem[] = [
            {
              key: 'cpu',
              label: 'CPU load',
              value: isOnline ? host.cpu.load1.toFixed(2) : '—',
              sub: isOnline
                ? `${host.cpu.cores} cores · ${host.cpu.load5.toFixed(2)} / ${host.cpu.load15.toFixed(2)}`
                : host.sourceStatus.error,
              tone: isOnline && host.cpu.load1 >= host.cpu.cores * 1.5 ? 'warn' : 'normal',
            },
            {
              key: 'memory',
              label: 'Memory',
              value: isOnline ? `${host.memory.usedPct}%` : '—',
              sub: isOnline ? `${formatBytes(host.memory.usedBytes)} / ${formatBytes(host.memory.totalBytes)}` : undefined,
              tone: host.memory.usedPct >= 90 ? 'error' : host.memory.usedPct >= 80 ? 'warn' : 'normal',
            },
            {
              key: 'disk',
              label: `Disk (${host.disk.mount})`,
              value: isOnline ? `${host.disk.usedPct}%` : '—',
              sub: isOnline
                ? `${(host.disk.usedBytes / 1_000_000_000).toFixed(1)}/${(host.disk.totalBytes / 1_000_000_000).toFixed(1)} GB${host.disk.inodesPct !== undefined ? ` · ${Math.round(host.disk.inodesPct)}% inodes` : ''}`
                : undefined,
              tone: host.disk.usedPct >= 90 ? 'error' : host.disk.usedPct >= 80 ? 'warn' : 'normal',
            },
            {
              key: 'containers',
              label: 'Containers',
              value: `${hostHealthy}/${host.containers.length}`,
              sub: `${hostRestarts} restart${hostRestarts === 1 ? '' : 's'}`,
              tone: hostHealthy < host.containers.length ? 'error' : 'normal',
              onClick: () => navigate('/p/ops/containers'),
            },
          ];

          if (idx === 0 && primaryBucket) {
            items.push({
              key: 'backups',
              label: 'S3 backups',
              value: formatBytes(primaryBucket.usedBytes),
              sub: primaryBucket.quotaPct !== undefined
                ? `${primaryBucket.quotaPct.toFixed(1)}% of ${formatBytes(primaryBucket.quotaBytes)}${totalSnapshots > 0 ? ` · ${totalSnapshots} snaps` : ''}`
                : `${primaryBucket.objectCount} objects`,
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
              label: 'Endpoints',
              value: `${healthyEndpoints}/${data.endpoints.length}`,
              sub: minTls !== undefined ? `min TLS ${minTls}d` : 'reachable',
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
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span>{host.label ?? host.hostId}</span>
                  {host.hostname && (
                    <span
                      style={{
                        fontFamily: MONO_FONT,
                        fontSize: 12,
                        fontWeight: 400,
                        color: 'var(--text-tertiary)',
                      }}
                    >
                      {host.hostname}
                    </span>
                  )}
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 400, color: isOnline ? 'var(--text-secondary)' : 'var(--error)' }}>
                    <StatusDot tone={hostStatusTone} label={isOnline ? 'online' : 'unreachable'} />
                    {isOnline ? 'online' : 'unreachable'}
                  </span>
                  {host.rebootRequired && <UITag variant="warning">Reboot required</UITag>}
                </span>
              }
              extra={
                host.uptimeSec !== undefined ? (
                  <span style={{ fontSize: 12, color: 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>
                    Uptime {formatUptime(host.uptimeSec)}
                  </span>
                ) : undefined
              }
            >
              <MetricBand items={items} />
              {host.systemd && host.systemd.length > 0 && (
                <div
                  style={{
                    borderTop: '1px solid var(--border-primary)',
                    marginTop: 14,
                    paddingTop: 12,
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px 14px',
                    flexWrap: 'wrap',
                  }}
                >
                  <span style={{ fontSize: 12, color: 'var(--text-tertiary)', marginRight: 2 }}>Systemd</span>
                  {host.systemd.map((unit) => {
                    const ok = unit.activeState === 'active';
                    return (
                      <span
                        key={unit.unit}
                        title={`${unit.unit}: ${unit.activeState} (${unit.subState})`}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 12,
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <StatusDot tone={ok ? 'ok' : 'error'} label={`${unit.unit} ${unit.activeState}`} />
                        <span style={{ fontFamily: MONO_FONT, color: 'var(--text-primary)' }}>{unit.unit}</span>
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
              title="Workloads & Resources"
              extra={
                <UIButton
                  variant="link"
                  size="small"
                  style={{ paddingInline: 0, height: 'auto', fontSize: 12.5, fontWeight: 500 }}
                  onClick={() => navigate('/p/ops/containers')}
                >
                  All containers
                </UIButton>
              }
              style={{ height: '100%' }}
            >
              {topContainers.length === 0 ? (
                <UIEmptyState title="No containers discovered" description="Run a collection to discover Docker workloads." />
              ) : (
                <div>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(0, 1fr) 64px 80px',
                      gap: 12,
                      paddingBottom: 6,
                      fontSize: 11,
                      fontWeight: 500,
                      textTransform: 'uppercase',
                      letterSpacing: '0.04em',
                      color: 'var(--text-tertiary)',
                    }}
                  >
                    <span>Container</span>
                    <span style={{ textAlign: 'right' }}>CPU</span>
                    <span style={{ textAlign: 'right' }}>Memory</span>
                  </div>
                  {topContainers.map((row) => {
                    const tone = containerTone(row);
                    return (
                      <div
                        key={`${row.hostId}:${row.runtime}:${row.name}`}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'minmax(0, 1fr) 64px 80px',
                          gap: 12,
                          alignItems: 'center',
                          padding: '7px 0',
                          borderTop: '1px solid var(--border-primary)',
                          fontSize: 13,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <StatusDot tone={tone} label={`${row.name}: ${row.state}`} />
                          <span
                            title={`${row.name} (${row.image})`}
                            style={{
                              fontFamily: MONO_FONT,
                              fontSize: 12.5,
                              color: tone === 'error' ? 'var(--error)' : 'var(--text-primary)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {row.name}
                          </span>
                          {row.runtime === 'rootless' && (
                            <span style={{ fontSize: 11, color: 'var(--text-tertiary)', flexShrink: 0 }}>
                              rootless
                            </span>
                          )}
                        </div>
                        <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                          {row.cpuPct !== undefined ? `${row.cpuPct}%` : '—'}
                        </span>
                        <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                          {row.memUsageBytes !== undefined ? formatBytes(row.memUsageBytes) : '—'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}

              <div style={{ borderTop: '1px solid var(--border-primary)', marginTop: 12, paddingTop: 12 }}>
                {showHostTrend ? (
                  <UILineChart data={hostChartData} xField="time" yField="value" colorField="metric" height={165} />
                ) : (
                  <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                    Historical trend builds automatically as snapshots accumulate ({validHostSamples.length} recorded)
                  </div>
                )}
              </div>
            </Surface>
          </UICol>

          <UICol xs={24} lg={12}>
            <Surface title="Backups & Endpoints" style={{ height: '100%' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
                  <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
                    S3 backup storage
                  </span>
                  <UIButton
                    variant="link"
                    size="small"
                    style={{ paddingInline: 0, height: 'auto', fontSize: 12.5, fontWeight: 500 }}
                    onClick={() => navigate('/p/ops/backups')}
                  >
                    Backups & S3
                  </UIButton>
                </div>
                {primaryBucket ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
                      <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                        {primaryBucket.label ?? primaryBucket.bucketId}
                      </span>
                      <span style={{ fontSize: 13, fontVariantNumeric: 'tabular-nums', color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
                        <strong>{formatBytes(primaryBucket.usedBytes)}</strong>
                        {primaryBucket.quotaBytes ? (
                          <span style={{ color: 'var(--text-tertiary)' }}> / {formatBytes(primaryBucket.quotaBytes)}</span>
                        ) : null}
                        {primaryBucket.quotaPct !== undefined ? (
                          <span style={{ color: 'var(--text-secondary)', fontSize: 12 }}> · {primaryBucket.quotaPct.toFixed(1)}%</span>
                        ) : null}
                      </span>
                    </div>
                    {primaryBucket.quotaPct !== undefined && (
                      <UIProgress
                        size="small"
                        showInfo={false}
                        style={{ margin: 0 }}
                        percent={Math.min(100, Math.round(primaryBucket.quotaPct))}
                        status={primaryBucket.thresholdState === 'critical' ? 'exception' : 'normal'}
                      />
                    )}
                    <div style={{ fontSize: 12, color: 'var(--text-tertiary)', lineHeight: '18px' }}>
                      {primaryBucket.objectCount} objects · versioning {primaryBucket.versioning}
                      {latestSnapshot ? ` · latest Restic ${formatRelativeTime(latestSnapshot.time)}` : ''}
                      {primaryBucket.forecast?.daysToQuota !== null && primaryBucket.forecast?.daysToQuota !== undefined
                        ? ` · ~${primaryBucket.forecast.daysToQuota}d to quota (${primaryBucket.forecast.mbPerDay} MB/d)`
                        : ''}
                    </div>
                    {bucketChartData.length > 0 && (
                      <div style={{ marginTop: 4 }}>
                        <UIAreaChart data={bucketChartData} xField="time" yField="gb" height={120} />
                      </div>
                    )}
                  </div>
                ) : (
                  <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>No S3 buckets configured.</div>
                )}
              </div>

              <div style={{ borderTop: '1px solid var(--border-primary)', margin: '16px 0' }} />

              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                  <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
                    Endpoints & TLS
                  </span>
                  <UIButton
                    variant="link"
                    size="small"
                    style={{ paddingInline: 0, height: 'auto', fontSize: 12.5, fontWeight: 500 }}
                    onClick={() => navigate('/p/ops/endpoints')}
                  >
                    Endpoints & TLS
                  </UIButton>
                </div>
                {data.endpoints.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>No endpoints configured.</div>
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
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'minmax(0, 1fr) 72px 64px 48px',
                          gap: 10,
                          alignItems: 'center',
                          padding: '7px 0',
                          borderTop: '1px solid var(--border-primary)',
                          fontSize: 13,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <StatusDot tone={ep.ok ? 'ok' : 'error'} label={ep.ok ? 'reachable' : 'error'} />
                          <span
                            title={ep.url}
                            style={{
                              color: ep.ok ? 'var(--text-primary)' : 'var(--error)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {ep.label ?? epHost}
                          </span>
                        </div>
                        <span style={{ fontSize: 12, fontFamily: MONO_FONT, color: ep.ok ? 'var(--text-tertiary)' : 'var(--error)', textAlign: 'right' }}>
                          {ep.statusCode !== undefined ? `HTTP ${ep.statusCode}` : 'ERR'}
                        </span>
                        <span style={{ fontSize: 12, fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)', textAlign: 'right' }}>
                          {ep.latencyMs !== undefined ? `${ep.latencyMs} ms` : '—'}
                        </span>
                        <span
                          style={{
                            fontSize: 12,
                            fontVariantNumeric: 'tabular-nums',
                            textAlign: 'right',
                            color: tlsErr ? 'var(--error)' : tlsWarn ? 'var(--warning)' : 'var(--text-secondary)',
                          }}
                        >
                          {ep.tlsDaysRemaining !== undefined ? `${ep.tlsDaysRemaining}d` : '—'}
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
          title="Incidents"
          subtitle={openIncidents.length === 0 ? 'No open incidents' : `${openIncidents.length} open`}
          extra={
            <UISegmented
              size="small"
              value={incidentFilter}
              onChange={(val) => setIncidentFilterChoice(val as 'open' | 'all')}
              options={[
                { label: `Open (${openIncidents.length})`, value: 'open' },
                { label: `All (${data.incidents.length})`, value: 'all' },
              ]}
            />
          }
          noPadding
        >
          <UITable<IncidentRow>
            ariaLabel="Ops incidents"
            dataSource={filteredIncidents}
            rowKey="id"
            pagination={filteredIncidents.length > 10 ? { pageSize: 10 } : false}
            columns={[
              {
                key: 'severity',
                title: 'Severity',
                dataIndex: 'severity',
                width: 104,
                render: (_: unknown, row) => {
                  const sev = row.severity;
                  if (row.status === 'resolved') {
                    return (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-tertiary)' }}>
                        <StatusDot tone="neutral" label={`${sev} (resolved)`} />
                        {sev}
                      </span>
                    );
                  }
                  if (sev === 'critical') { return <UITag variant="error">critical</UITag>; }
                  if (sev === 'warn') { return <UITag variant="warning">warn</UITag>; }
                  return <UITag variant="info">info</UITag>;
                },
              },
              {
                key: 'entityId',
                title: 'Entity',
                dataIndex: 'entityId',
                width: 210,
                render: (val: unknown) => {
                  const { scope, name } = formatEntityLabel(String(val));
                  return (
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontFamily: MONO_FONT, fontSize: 12, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={String(val)}>
                        {name}
                      </div>
                      {scope && <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{scope}</div>}
                    </div>
                  );
                },
              },
              {
                key: 'summary',
                title: 'Summary',
                dataIndex: 'summary',
                render: (val: unknown) => <span style={{ fontSize: 13, fontWeight: 400, color: 'var(--text-primary)' }}>{String(val)}</span>,
              },
              {
                key: 'status',
                title: 'Status',
                dataIndex: 'status',
                width: 96,
                render: (val: unknown) =>
                  val === 'open' ? (
                    <UITag variant="warning">open</UITag>
                  ) : (
                    <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>resolved</span>
                  ),
              },
              {
                key: 'openedAt',
                title: 'Opened',
                dataIndex: 'openedAt',
                width: 180,
                render: (val: unknown) => {
                  const iso = String(val);
                  return (
                    <span
                      title={iso}
                      style={{ whiteSpace: 'nowrap', fontSize: 12, fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)' }}
                    >
                      {formatShortDateTime(iso)}{' '}
                      <span style={{ color: 'var(--text-tertiary)' }}>({formatRelativeTime(iso)})</span>
                    </span>
                  );
                },
              },
            ]}
          />
        </Surface>
      </UIStack>
    </UIPage>
  );
}
