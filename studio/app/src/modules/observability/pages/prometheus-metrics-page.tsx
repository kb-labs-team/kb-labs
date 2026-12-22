import * as React from 'react';
import { useNavigate } from 'react-router-dom';
import {
  UIAreaChart,
  UIButton,
  UICopyButton,
  UIDrawer,
  UIErrorState,
  UIIcon,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISkeleton,
  UIStatusMark,
  type UIStatusMarkTone,
  UITabs,
  useChartColors,
} from '@kb-labs/studio-ui-kit';
import {
  useHealthStatus,
  useMetricsHistory,
  usePlatformHealth,
  useProjectRestHealth,
  useProjects,
  usePrometheusMetrics,
  useStateBrokerStats,
  type HistoricalDataPoint,
  type OperationMetricSummary,
} from '@kb-labs/studio-data-client';
import type { ServiceObservabilityHealth } from '@kb-labs/core-contracts';
import { useTheme } from '@kb-labs/studio-hooks';
import { useDataSources } from '../../../providers/data-sources-provider';
import { useProjectContext } from '../../../providers/project-context-provider';
import styles from './prometheus-metrics-page.module.css';

type TimeRange = '1m' | '5m' | '10m' | '30m' | '1h';

const RANGE_OPTIONS: Array<{ label: string; value: TimeRange }> = [
  { label: '1m', value: '1m' },
  { label: '5m', value: '5m' },
  { label: '10m', value: '10m' },
  { label: '30m', value: '30m' },
  { label: '1h', value: '1h' },
];

function formatUptime(seconds?: number): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function formatMs(value?: number, decimals = 1): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(decimals)} ms`;
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  return `${Math.floor(diffSec / 3600)}h ago`;
}

function statusToTone(status?: string): UIStatusMarkTone {
  if (status === 'healthy' || status === 'ready' || status === 'up' || status === 'ok') return 'success';
  if (status === 'degraded' || status === 'warn' || status === 'starting') return 'warning';
  if (status === 'unhealthy' || status === 'error' || status === 'down') return 'error';
  return 'default';
}

function shortTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function cleanOperationForSearch(operation: string): string {
  return operation
    .replace(/^http\.(GET|POST|PUT|PATCH|DELETE|HEAD)\s+/i, '')
    .replace(/\/\*$/, '')
    .trim();
}

function sanitizeSeries(points: HistoricalDataPoint[] | undefined): HistoricalDataPoint[] {
  if (!points || points.length === 0) return [];
  return [...points].sort((a, b) => a.timestamp - b.timestamp);
}

interface ServiceRow {
  key: string;
  name: string;
  scope: 'platform' | 'project';
  snapshot: ServiceObservabilityHealth;
}

interface OperationRow extends OperationMetricSummary {
  key: string;
  source: 'rest' | 'gateway';
}

const CHART_AXIS_CONFIG = {
  x: {
    labelAutoRotate: false,
    labelAutoHide: true,
    tickCount: 4,
  },
  y: {
    tickCount: 4,
  },
};

export function PrometheusMetricsPage() {
  const sources = useDataSources();
  const { projectId } = useProjectContext();
  const navigate = useNavigate();
  const palette = useChartColors();
  const [range, setRange] = React.useState<TimeRange>('10m');
  const [endpointsOpen, setEndpointsOpen] = React.useState(false);

  const metricsQuery = usePrometheusMetrics(sources.observability);
  const restHealthQuery = useProjectRestHealth(sources.observability);
  const gatewayHealthQuery = useHealthStatus(sources.system);
  const platformHealthQuery = usePlatformHealth(sources.system);
  const projectsQuery = useProjects(sources.projects);
  const stateBrokerQuery = useStateBrokerStats(sources.observability);

  const requestsHistory = useMetricsHistory(sources.observability, {
    metric: 'requests',
    range,
    interval: '5s',
  });
  const errorsHistory = useMetricsHistory(sources.observability, {
    metric: 'errors',
    range,
    interval: '5s',
  });
  const latencyHistory = useMetricsHistory(sources.observability, {
    metric: 'latency',
    range,
    interval: '5s',
  });

  const handleRefresh = React.useCallback(() => {
    void metricsQuery.refetch();
    void restHealthQuery.refetch();
    void gatewayHealthQuery.refetch();
    void platformHealthQuery.refetch();
    void requestsHistory.refetch();
    void errorsHistory.refetch();
    void latencyHistory.refetch();
    void stateBrokerQuery.refetch();
  }, [
    metricsQuery,
    restHealthQuery,
    gatewayHealthQuery,
    platformHealthQuery,
    requestsHistory,
    errorsHistory,
    latencyHistory,
    stateBrokerQuery,
  ]);

  const data = metricsQuery.data;
  const gwSnapshot = gatewayHealthQuery.data?.snapshot;
  const restSnapshot = restHealthQuery.data ?? null;
  const platformHealth = platformHealthQuery.data ?? null;

  const projectNames = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projectsQuery.data ?? []) {
      map.set(p.id, p.name);
    }
    return map;
  }, [projectsQuery.data]);

  const activeProjectName = (projectId ? projectNames.get(projectId) : undefined) ?? projectId ?? '—';

  const trafficSeries = React.useMemo(() => {
    const reqs = sanitizeSeries(requestsHistory.data);
    const errs = sanitizeSeries(errorsHistory.data);
    const out: Array<{ time: string; type: string; value: number }> = [];
    for (let i = 0; i < reqs.length; i++) {
      const point = reqs[i]!;
      const prev = i > 0 ? reqs[i - 1]!.value : point.value;
      out.push({
        time: shortTime(point.timestamp),
        type: 'Requests',
        value: i === 0 ? 0 : Math.max(0, point.value - prev),
      });
    }
    for (let i = 0; i < errs.length; i++) {
      const point = errs[i]!;
      const prev = i > 0 ? errs[i - 1]!.value : point.value;
      out.push({
        time: shortTime(point.timestamp),
        type: 'Errors',
        value: i === 0 ? 0 : Math.max(0, point.value - prev),
      });
    }
    return out;
  }, [requestsHistory.data, errorsHistory.data]);

  const latencySeries = React.useMemo(() => {
    return sanitizeSeries(latencyHistory.data).map((point) => ({
      time: shortTime(point.timestamp),
      value: Number(point.value.toFixed(1)),
    }));
  }, [latencyHistory.data]);

  const palette = useChartColors();
  const requestsColor = palette.getColor(0);
  const errorsColor = palette.error;
  const trafficColorMap: Record<string, string> = {
    Requests: requestsColor,
    Errors: errorsColor,
  };

  const trafficTickSet = React.useMemo(() => {
    const times = [...new Set(trafficSeries.map((pt) => pt.time))];
    if (times.length <= 5) { return new Set(times); }
    const out = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      const idx = Math.round((i * (times.length - 1)) / 4);
      const t = times[idx];
      if (t) { out.add(t); }
    }
    return out;
  }, [trafficSeries]);

  const latencyTickSet = React.useMemo(() => {
    const times = latencySeries.map((pt) => pt.time);
    if (times.length <= 5) { return new Set(times); }
    const out = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      const idx = Math.round((i * (times.length - 1)) / 4);
      const t = times[idx];
      if (t) { out.add(t); }
    }
    return out;
  }, [latencySeries]);

  const buildTimeAxis = (tickSet: Set<string>) => ({
    x: {
      tick: false,
      labelAutoRotate: false,
      labelAutoHide: false,
      labelFormatter: (v: string) => {
        if (!tickSet.has(v)) { return ''; }
        return typeof v === 'string' && v.length >= 8 ? v.slice(0, 5) : v;
      },
    },
    y: CHART_AXIS_CONFIG.y,
  });

  const services = React.useMemo<ServiceRow[]>(() => {
    const rows: ServiceRow[] = [];
    if (gwSnapshot) {
      rows.push({ key: 'gateway', name: 'Gateway', scope: 'platform', snapshot: gwSnapshot });
    }
    if (restSnapshot) {
      rows.push({ key: 'rest', name: 'Project REST', scope: 'project', snapshot: restSnapshot });
    }
    return rows;
  }, [gwSnapshot, restSnapshot]);

  const operations = React.useMemo<OperationRow[]>(() => {
    const rows: OperationRow[] = [];
    for (const op of data?.operations ?? []) {
      rows.push({ key: `rest:${op.operation}`, source: 'rest', ...op });
    }
    for (const op of gwSnapshot?.topOperations ?? []) {
      rows.push({
        key: `gateway:${op.operation}`,
        source: 'gateway',
        operation: op.operation,
        count: op.count ?? 0,
        errors: op.errorCount ?? 0,
        avgDurationMs: op.avgDurationMs ?? 0,
      });
    }
    return rows.sort((a, b) => b.count - a.count || b.avgDurationMs - a.avgDurationMs);
  }, [data?.operations, gwSnapshot?.topOperations]);

  const openLogs = React.useCallback(
    (params: Record<string, string>) => {
      const qs = new URLSearchParams({ mode: 'history', ...params });
      navigate(`/observability/logs?${qs.toString()}`);
    },
    [navigate],
  );

  if (metricsQuery.isError) {
    return (
      <UIPage>
        <UIPageHeader title="Metrics" />
        <UIErrorState
          layout="panel"
          title="Metrics unavailable"
          description={
            metricsQuery.error instanceof Error
              ? metricsQuery.error.message
              : 'Could not reach the project REST /metrics endpoint.'
          }
          onRetry={handleRefresh}
        />
      </UIPage>
    );
  }

  if (metricsQuery.isLoading || !data) {
    return (
      <UIPage>
        <UIPageHeader title="Metrics" />
        <UISkeleton active lines={10} />
      </UIPage>
    );
  }

  const totalRequests = data.requests?.total ?? 0;
  const clientErrors = data.requests?.clientErrors ?? 0;
  const serverErrors = data.requests?.serverErrors ?? 0;
  const totalErrors = clientErrors + serverErrors;
  const errorRate = totalRequests > 0 ? (totalErrors / totalRequests) * 100 : 0;
  const runtimes = platformHealth?.projectRuntimes;
  const adapters = Object.entries(platformHealth?.adapters ?? {});
  const upstreams = Object.entries(platformHealth?.upstreams ?? {});
  const adaptersOk = adapters.filter(([, a]) => a.available).length;
  const upstreamsOk = upstreams.filter(([, u]) => u.status === 'up' || u.status === 'healthy').length;
  const failingDeps = [
    ...adapters.filter(([, a]) => !a.available).map(([id]) => `adapter:${id} unavailable`),
    ...upstreams.filter(([, u]) => u.status !== 'up' && u.status !== 'healthy').map(([id, u]) => `upstream:${id} ${u.status}`),
  ];

  const cacheStats = stateBrokerQuery.data;
  const namespaceEntries = Object.entries(cacheStats?.namespaces ?? {});
  const gatewayBase = sources.system.getBaseUrl().replace(/\/api\/v1\/?$/, '');
  const projectRestPrefix = projectId ? `${gatewayBase}/api/v1/projects/${projectId}/rest` : '';

  const scrapeEndpoints = [
    { label: 'Gateway health', url: `${gatewayBase}/health` },
    { label: 'Gateway readiness', url: `${gatewayBase}/ready` },
    { label: 'Gateway observability health', url: `${gatewayBase}/observability/health` },
    { label: 'Gateway Prometheus metrics', url: `${gatewayBase}/metrics` },
    ...(projectRestPrefix
      ? [
          { label: 'Project REST Prometheus metrics', url: `${projectRestPrefix}/metrics` },
          { label: 'Project REST observability health', url: `${projectRestPrefix}/observability/health` },
        ]
      : []),
  ];

  const capabilities = Array.from(
    new Set([...(gwSnapshot?.capabilities ?? []), ...(restSnapshot?.capabilities ?? [])]),
  );

  const overviewTab = (
    <div className={styles.tabStack}>
      {/* Surface 1 — Selected project traffic & smooth time-series */}
      <section className={styles.surface}>
        <div className={styles.surfaceHeader}>
          <div className={styles.surfaceTitleGroup}>
            <h2 className={styles.surfaceTitle}>Project REST</h2>
            <UIStatusMark
              tone={statusToTone(restSnapshot?.status ?? 'healthy')}
              label={restSnapshot?.status ?? 'healthy'}
              muted
            />
          </div>
          <div className={styles.surfaceMeta}>
            <span>Selected project · {activeProjectName}</span>
          </div>
        </div>

        <dl className={styles.kpiStrip}>
          <div className={styles.kpiItem}>
            <dt className={styles.kpiLabel}>Requests</dt>
            <dd className={styles.kpiValue}>{totalRequests.toLocaleString()}</dd>
            <span className={styles.kpiSub}>
              {(data.requests?.success ?? 0).toLocaleString()} ok · {totalErrors} errors
            </span>
          </div>
          <div className={styles.kpiItem}>
            <dt className={styles.kpiLabel}>Error rate</dt>
            <dd className={`${styles.kpiValue} ${errorRate > 5 ? styles.toneError : errorRate > 0 ? styles.toneWarning : ''}`}>
              {errorRate.toFixed(1)}
              <span className={styles.kpiUnit}>%</span>
            </dd>
            <span className={styles.kpiSub}>
              {clientErrors} 4xx · {serverErrors} 5xx
            </span>
          </div>
          <div className={styles.kpiItem}>
            <dt className={styles.kpiLabel}>Latency p50</dt>
            <dd className={styles.kpiValue}>
              {data.latency.p50.toFixed(1)}
              <span className={styles.kpiUnit}>ms</span>
            </dd>
            <span className={styles.kpiSub}>
              p95 {data.latency.p95.toFixed(1)} · p99 {data.latency.p99.toFixed(1)} ms
            </span>
          </div>
          <div className={styles.kpiItem}>
            <dt className={styles.kpiLabel}>Uptime</dt>
            <dd className={styles.kpiValue}>{formatUptime(data.uptime?.seconds)}</dd>
            <span className={styles.kpiSub}>
              {data.latency.min.toFixed(1)}–{data.latency.max.toFixed(1)} ms · avg {data.latency.average.toFixed(1)}
            </span>
          </div>
        </dl>

        <div className={styles.chartsGrid}>
          <div className={styles.chartBlock}>
            <div className={styles.chartHead}>
              <span>Interval requests &amp; errors</span>
              <span className={styles.chartLegend}>
                <span className={styles.legendItem}>
                  <span className={styles.legendDot} style={{ background: trafficColorMap['Requests'] }} />
                  Requests
                </span>
                <span className={styles.legendItem}>
                  <span className={styles.legendDot} style={{ background: trafficColorMap['Errors'] }} />
                  Errors
                </span>
              </span>
            </div>
            {requestsHistory.isError || errorsHistory.isError ? (
              <UIErrorState
                layout="panel"
                title="Traffic history unavailable"
                description="Could not load interval history from /observability/metrics/history."
                onRetry={() => {
                  void requestsHistory.refetch();
                  void errorsHistory.refetch();
                }}
              />
            ) : trafficSeries.length === 0 ? (
              <div className={styles.chartEmpty}>No interval samples recorded yet.</div>
            ) : (
              <UIAreaChart
                data={trafficSeries}
                xField="time"
                yField="value"
                colorField="type"
                colors={[requestsColor, errorsColor]}
                scale={{ color: { domain: ['Requests', 'Errors'], range: [requestsColor, errorsColor] } }}
                height={200}
                paddingRight={24}
                legend={false}
                style={{ fillOpacity: 0.14 }}
                line={{ style: { lineWidth: 1.75 } }}
                axis={buildTimeAxis(trafficTickSet)}
              />
            )}
          </div>

          <div className={styles.chartBlock}>
            <div className={styles.chartHead}>
              <span>Average latency (ms)</span>
              <span className={styles.muted}>Window: {range}</span>
            </div>
            {latencyHistory.isError ? (
              <UIErrorState
                layout="panel"
                title="Latency history unavailable"
                description="Could not load latency series from /observability/metrics/history."
                onRetry={() => {
                  void latencyHistory.refetch();
                }}
              />
            ) : latencySeries.length === 0 ? (
              <div className={styles.chartEmpty}>No latency samples recorded yet.</div>
            ) : (
              <UIAreaChart
                data={latencySeries}
                xField="time"
                yField="value"
                height={200}
                paddingRight={24}
                legend={false}
                style={{ fillOpacity: 0.14 }}
                line={{ style: { lineWidth: 1.75 } }}
                axis={buildTimeAxis(latencyTickSet)}
              />
            )}
          </div>
        </div>
      </section>

      {/* Surface 2 — Platform fleet: services, runtimes, cache (no redundant walls) */}
      <section className={styles.surface}>
        <div className={styles.surfaceHeader}>
          <div className={styles.surfaceTitleGroup}>
            <h2 className={styles.surfaceTitle}>Platform fleet</h2>
          </div>
          <div className={styles.surfaceMeta}>
            {adapters.length > 0 && (
              <UIStatusMark
                tone={adaptersOk === adapters.length ? 'success' : 'error'}
                label={`Adapters ${adaptersOk}/${adapters.length} ok`}
                muted={adaptersOk === adapters.length}
              />
            )}
            {upstreams.length > 0 && (
              <UIStatusMark
                tone={upstreamsOk === upstreams.length ? 'success' : 'error'}
                label={`Upstreams ${upstreamsOk}/${upstreams.length} up`}
                muted={upstreamsOk === upstreams.length}
              />
            )}
          </div>
        </div>

        {failingDeps.length > 0 && (
          <div className={styles.issueStrip}>
            {failingDeps.map((item) => (
              <span key={item}>{item}</span>
            ))}
          </div>
        )}

        <div className={styles.servicesList}>
          {services.length === 0 ? (
            <div className={styles.emptyLine}>No service health snapshots available.</div>
          ) : (
            services.map((row) => {
              const badChecks = row.snapshot.checks.filter((c) => c.status !== 'ok');
              const checkSummary =
                badChecks.length === 0
                  ? `${row.snapshot.checks.length}/${row.snapshot.checks.length} checks ok`
                  : badChecks.map((c) => `${c.id}: ${c.status}`).join(' · ');
              return (
                <div key={row.key} className={styles.serviceRow}>
                  <div className={styles.serviceIdentity}>
                    <div className={styles.serviceNameLine}>
                      <UIStatusMark tone={statusToTone(row.snapshot.status)} />
                      <span className={styles.serviceName}>{row.name}</span>
                      <span className={styles.scopePill}>{row.scope}</span>
                    </div>
                    <div className={styles.serviceSubLine}>
                      <span className={styles.serviceInstance}>{row.snapshot.instanceId}</span>
                      <span>·</span>
                      <span className={badChecks.length > 0 ? styles.toneWarning : undefined}>
                        {checkSummary}
                      </span>
                    </div>
                  </div>
                  <div className={styles.serviceStat}>
                    <span className={styles.serviceStatLabel}>CPU</span>
                    <span className={styles.serviceStatVal}>
                      {row.snapshot.snapshot?.cpuPercent !== undefined
                        ? `${row.snapshot.snapshot.cpuPercent.toFixed(1)}%`
                        : '—'}
                    </span>
                  </div>
                  <div className={styles.serviceStat}>
                    <span className={styles.serviceStatLabel}>RSS / Heap</span>
                    <span className={styles.serviceStatVal}>
                      {formatBytes(row.snapshot.snapshot?.rssBytes)} / {formatBytes(row.snapshot.snapshot?.heapUsedBytes)}
                    </span>
                  </div>
                  <div className={styles.serviceStat}>
                    <span className={styles.serviceStatLabel}>Lag</span>
                    <span className={styles.serviceStatVal}>
                      {formatMs(row.snapshot.snapshot?.eventLoopLagMs)}
                    </span>
                  </div>
                  <div className={styles.serviceStat}>
                    <span className={styles.serviceStatLabel}>Ops</span>
                    <span className={styles.serviceStatVal}>
                      {row.snapshot.snapshot?.activeOperations ?? '—'}
                    </span>
                  </div>
                  <div className={styles.serviceStat}>
                    <span className={styles.serviceStatLabel}>Uptime</span>
                    <span className={styles.serviceStatVal}>
                      {formatUptime(row.snapshot.uptimeSec)}
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className={styles.fleetSubGrid}>
          <div>
            <div className={styles.subSectionHeader}>
              <h3 className={styles.subSectionTitle}>Project runtimes</h3>
              <span className={styles.subSectionMeta}>
                {runtimes ? `${runtimes.active} / ${runtimes.limit}` : '—'}
              </span>
            </div>
            {!runtimes || runtimes.runtimes.length === 0 ? (
              <div className={styles.emptyLine}>No warm project runtimes initialized.</div>
            ) : (
              <div>
                {runtimes.runtimes.map((rt) => (
                  <div key={rt.projectId} className={styles.compactRow}>
                    <span className={styles.compactLeft}>
                      <UIStatusMark tone={statusToTone(rt.state)} />
                      <span>{projectNames.get(rt.projectId) ?? rt.projectId}</span>
                    </span>
                    <span className={styles.compactMeta}>
                      <span>inflight {rt.inflight}</span>
                      <span>restarts {rt.restarts}</span>
                      {rt.keptRunningSchedules !== undefined && rt.keptRunningSchedules > 0 && (
                        <span>sched {rt.keptRunningSchedules}</span>
                      )}
                      <span>{formatRelativeTime(rt.lastUsedAt)}</span>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div>
            <div className={styles.subSectionHeader}>
              <h3 className={styles.subSectionTitle}>State Broker cache</h3>
              <span className={styles.subSectionMeta}>
                {cacheStats ? `up ${formatUptime(cacheStats.uptime / 1000)}` : '—'}
              </span>
            </div>
            {stateBrokerQuery.isError ? (
              <div className={styles.emptyLine}>State Broker unavailable.</div>
            ) : !cacheStats ? (
              <UISkeleton active lines={2} />
            ) : (
              <>
                <dl className={styles.cacheMiniGrid}>
                  <div>
                    <dt className={styles.cacheMiniLabel}>Hit rate</dt>
                    <dd className={styles.cacheMiniValue}>{(cacheStats.hitRate * 100).toFixed(1)}%</dd>
                  </div>
                  <div>
                    <dt className={styles.cacheMiniLabel}>Entries</dt>
                    <dd className={styles.cacheMiniValue}>{cacheStats.totalEntries}</dd>
                  </div>
                  <div>
                    <dt className={styles.cacheMiniLabel}>Size</dt>
                    <dd className={styles.cacheMiniValue}>{formatBytes(cacheStats.totalSize)}</dd>
                  </div>
                  <div>
                    <dt className={styles.cacheMiniLabel}>Evictions</dt>
                    <dd className={`${styles.cacheMiniValue} ${cacheStats.evictions > 100 ? styles.toneWarning : ''}`}>
                      {cacheStats.evictions}
                    </dd>
                  </div>
                </dl>
                {namespaceEntries.length > 0 && (
                  <div className={styles.namespaceLine}>
                    {namespaceEntries.map(([name, info]) => (
                      <span key={name}>
                        {name} · {info.entries} · {formatBytes(info.size)}
                      </span>
                    ))}
                  </div>
                )}
                {data.redis.lastStatus && (
                  <div className={styles.namespaceLine}>
                    <UIStatusMark
                      tone={data.redis.lastStatus.healthy ? 'success' : 'error'}
                      label={`Redis ${data.redis.lastStatus.state}`}
                      muted={data.redis.lastStatus.healthy}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  );

  const pluginsTab = (
    <div className={styles.tabStack}>
      <section className={styles.surface}>
        <div className={styles.surfaceHeader}>
          <div className={styles.surfaceTitleGroup}>
            <h2 className={styles.surfaceTitle}>Per-Plugin Traffic</h2>
          </div>
          <div className={styles.surfaceMeta}>
            <span>Selected project · {activeProjectName}</span>
          </div>
        </div>
        {(data.perPlugin ?? []).length === 0 ? (
          <div className={styles.emptyLine}>
            No plugin REST traffic recorded since the REST process started.
          </div>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.flatTable}>
              <thead>
                <tr>
                  <th>Plugin</th>
                  <th className={styles.num}>Requests</th>
                  <th className={styles.num}>Errors</th>
                  <th className={styles.num}>Error rate</th>
                  <th className={styles.num}>Avg latency</th>
                  <th className={styles.num} />
                </tr>
              </thead>
              <tbody>
                {data.perPlugin.map((record) => {
                  const rate = record.requests > 0 ? (record.errors / record.requests) * 100 : 0;
                  return (
                    <tr key={record.pluginId}>
                      <td className={styles.mono}>{record.pluginId}</td>
                      <td className={styles.num}>{record.requests}</td>
                      <td className={`${styles.num} ${record.errors > 0 ? styles.toneError : ''}`}>
                        {record.errors}
                      </td>
                      <td className={`${styles.num} ${rate > 5 ? styles.toneError : rate > 0 ? styles.toneWarning : ''}`}>
                        {rate.toFixed(1)}%
                      </td>
                      <td className={styles.num}>{formatMs(record.latency?.average)}</td>
                      <td className={styles.num}>
                        <UIButton
                          size="small"
                          variant="text"
                          onClick={() =>
                            openLogs({
                              plugin: record.pluginId,
                              ...(record.errors > 0 ? { level: 'error,fatal' } : {}),
                            })
                          }
                        >
                          Logs →
                        </UIButton>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className={styles.surface}>
        <div className={styles.surfaceHeader}>
          <div className={styles.surfaceTitleGroup}>
            <h2 className={styles.surfaceTitle}>Top Operations &amp; Routes</h2>
          </div>
          <div className={styles.surfaceMeta}>
            <span>Merged REST &amp; Gateway</span>
            {totalErrors > 0 && (
              <UIButton size="small" variant="text" onClick={() => openLogs({ level: 'error,fatal' })}>
                View error logs →
              </UIButton>
            )}
          </div>
        </div>
        {operations.length === 0 ? (
          <div className={styles.emptyLine}>No operations recorded yet.</div>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.flatTable}>
              <thead>
                <tr>
                  <th>Operation</th>
                  <th>Source</th>
                  <th className={styles.num}>Requests</th>
                  <th className={styles.num}>Errors</th>
                  <th className={styles.num}>Avg latency</th>
                  <th className={styles.num} />
                </tr>
              </thead>
              <tbody>
                {operations.slice(0, 20).map((row) => (
                  <tr key={row.key}>
                    <td className={styles.mono}>{row.operation}</td>
                    <td className={styles.muted}>{row.source}</td>
                    <td className={styles.num}>{row.count}</td>
                    <td className={`${styles.num} ${row.errors > 0 ? styles.toneError : ''}`}>
                      {row.errors}
                    </td>
                    <td className={styles.num}>{formatMs(row.avgDurationMs)}</td>
                    <td className={styles.num}>
                      <UIButton
                        size="small"
                        variant="text"
                        onClick={() => openLogs({ search: cleanOperationForSearch(row.operation) })}
                      >
                        Logs →
                      </UIButton>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {(Object.keys(data.errors?.byStatusCode ?? {}).length > 0 || data.pluginMounts) && (
        <section className={styles.surface}>
          <div className={styles.fleetSubGrid} style={{ paddingTop: 0 }}>
            {Object.keys(data.errors?.byStatusCode ?? {}).length > 0 && (
              <div>
                <div className={styles.subSectionHeader}>
                  <h3 className={styles.subSectionTitle}>HTTP error codes</h3>
                </div>
                {Object.entries(data.errors.byStatusCode)
                  .sort(([a], [b]) => Number(b) - Number(a))
                  .map(([code, count]) => (
                    <div key={code} className={styles.compactRow}>
                      <span className={styles.compactLeft}>
                        <UIStatusMark tone={Number(code) >= 500 ? 'error' : 'warning'} />
                        <span className={styles.mono}>HTTP {code}</span>
                      </span>
                      <span className={styles.compactMeta}>{count}</span>
                    </div>
                  ))}
              </div>
            )}

            {data.pluginMounts && (
              <div>
                <div className={styles.subSectionHeader}>
                  <h3 className={styles.subSectionTitle}>Plugin mounts</h3>
                  <span className={styles.subSectionMeta}>Last mount run</span>
                </div>
                <dl className={styles.cacheMiniGrid}>
                  <div>
                    <dt className={styles.cacheMiniLabel}>Total</dt>
                    <dd className={styles.cacheMiniValue}>{data.pluginMounts.total}</dd>
                  </div>
                  <div>
                    <dt className={styles.cacheMiniLabel}>Succeeded</dt>
                    <dd className={styles.cacheMiniValue}>{data.pluginMounts.succeeded}</dd>
                  </div>
                  <div>
                    <dt className={styles.cacheMiniLabel}>Failed</dt>
                    <dd className={`${styles.cacheMiniValue} ${data.pluginMounts.failed > 0 ? styles.toneError : ''}`}>
                      {data.pluginMounts.failed}
                    </dd>
                  </div>
                  <div>
                    <dt className={styles.cacheMiniLabel}>Elapsed</dt>
                    <dd className={styles.cacheMiniValue}>{Math.round(data.pluginMounts.elapsedMs)} ms</dd>
                  </div>
                </dl>
              </div>
            )}
          </div>
        </section>
      )}

      {(data.perTenant?.length ?? 0) > 1 && (
        <section className={styles.surface}>
          <div className={styles.surfaceHeader}>
            <h2 className={styles.surfaceTitle}>Per-Tenant Metrics</h2>
          </div>
          <div className={styles.tableWrap}>
            <table className={styles.flatTable}>
              <thead>
                <tr>
                  <th>Tenant</th>
                  <th className={styles.num}>Requests</th>
                  <th className={styles.num}>Errors</th>
                  <th className={styles.num}>Avg latency</th>
                </tr>
              </thead>
              <tbody>
                {data.perTenant.map((item) => (
                  <tr key={item.tenantId}>
                    <td className={styles.mono}>{item.tenantId}</td>
                    <td className={styles.num}>{item.requests}</td>
                    <td className={styles.num}>{item.errors}</td>
                    <td className={styles.num}>{formatMs(item.latency?.average)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );

  return (
    <UIPage>
      <UIPageHeader
        title="Metrics"
        description="Project REST throughput, latency, and platform fleet health"
        actions={
          <div className={styles.headerActions}>
            <UISegmented
              value={range}
              onChange={(value) => setRange(value as TimeRange)}
              options={RANGE_OPTIONS}
            />
            <UIButton variant="text" onClick={() => setEndpointsOpen(true)}>
              Endpoints
            </UIButton>
            <UIButton
              variant="text"
              icon={<UIIcon name="ReloadOutlined" />}
              loading={metricsQuery.isFetching}
              onClick={handleRefresh}
            >
              Refresh
            </UIButton>
            <UIButton onClick={() => openLogs({})}>
              View Logs
            </UIButton>
          </div>
        }
        tabs={
          <UITabs
            syncUrl="search"
            items={[
              { key: 'overview', label: 'Overview', children: overviewTab },
              { key: 'routes', label: 'Plugins & Operations', children: pluginsTab },
            ]}
          />
        }
      />

      <UIDrawer
        open={endpointsOpen}
        onClose={() => setEndpointsOpen(false)}
        width={520}
        title="Endpoints"
      >
        <div>
          <div className={styles.muted}>
            {gwSnapshot?.schema ?? restSnapshot?.schema ?? 'kb.observability/1'} · v
            {gwSnapshot?.contractVersion ?? restSnapshot?.contractVersion ?? '1.0'}
          </div>
          <div className={styles.drawerSectionHeading}>Canonical scrape &amp; health URLs</div>
          <div>
            {scrapeEndpoints.map((ep) => (
              <div key={ep.url} className={styles.endpointRow}>
                <div className={styles.endpointInfo}>
                  <span className={styles.endpointLabel}>{ep.label}</span>
                  <span className={styles.endpointUrl}>{ep.url}</span>
                </div>
                <UICopyButton value={ep.url} size="small" />
              </div>
            ))}
          </div>
          {capabilities.length > 0 && (
            <>
              <div className={styles.drawerSectionHeading}>Advertised capabilities</div>
              <div className={styles.capabilitiesText}>{capabilities.join(' · ')}</div>
            </>
          )}
        </div>
      </UIDrawer>
    </UIPage>
  );
}
