import * as React from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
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
  UISkeletonDashboard,
  UISkeletonKeyValue,
  UIStatusMark,
  type UIStatusMarkTone,
  UITabs,
  UITable,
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
import { useLocale } from '@kb-labs/studio-hooks';
import { useDataSources } from '../../../providers/data-sources-provider';
import { useProjectContext } from '../../../providers/project-context-provider';
import {
  cacheToneColor,
  formatCacheHitRate,
  formatCacheSize,
  formatInteger,
  getCacheEvictionsTone,
  getCacheHitRateTone,
} from '../utils/cache-metrics';
import styles from './prometheus-metrics-page.module.css';

type TimeRange = '1m' | '5m' | '10m' | '30m' | '1h';
const VALID_RANGES = new Set<TimeRange>(['1m', '5m', '10m', '30m', '1h']);

const RANGE_KEYS: TimeRange[] = ['1m', '5m', '10m', '30m', '1h'];

function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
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
  const { t } = useLocale();
  const sources = useDataSources();
  const { projectId } = useProjectContext();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const palette = useChartColors();
  const urlRange = searchParams.get('range') as TimeRange | null;
  const range: TimeRange = urlRange && VALID_RANGES.has(urlRange) ? urlRange : '10m';
  const setRange = React.useCallback(
    (nextRange: TimeRange) => {
      const next = new URLSearchParams(searchParams);
      if (nextRange === '10m') {
        next.delete('range');
      } else {
        next.set('range', nextRange);
      }
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );
  const [endpointsOpen, setEndpointsOpen] = React.useState(false);

  const rangeOptions = React.useMemo(
    () =>
      RANGE_KEYS.map((val) => ({
        value: val,
        label: t(`observability.metrics.range.${val}`, undefined, val),
      })),
    [t],
  );

  const localizeStatus = React.useCallback(
    (status?: string): string => {
      switch (status) {
        case 'healthy':
          return t('observability.metrics.statusHealthy', undefined, 'healthy');
        case 'degraded':
          return t('observability.metrics.statusDegraded', undefined, 'degraded');
        case 'unhealthy':
          return t('observability.metrics.statusUnhealthy', undefined, 'unhealthy');
        case 'ready':
          return t('observability.metrics.statusReady', undefined, 'ready');
        case 'starting':
          return t('observability.metrics.statusStarting', undefined, 'starting');
        case 'up':
          return t('observability.metrics.statusUp', undefined, 'up');
        case 'down':
          return t('observability.metrics.statusDown', undefined, 'down');
        default:
          return status ?? '—';
      }
    },
    [t],
  );

  const formatUptimeLocalized = (seconds?: number): string => {
    if (seconds === undefined || !Number.isFinite(seconds)) return '—';
    const total = Math.max(0, Math.floor(seconds));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (days > 0) {
      return t('observability.metrics.durationDaysHours', { days, hours }, '{days}d {hours}h');
    }
    if (hours > 0) {
      return t('observability.metrics.durationHoursMinutes', { hours, minutes }, '{hours}h {minutes}m');
    }
    return t('observability.metrics.durationMinutes', { minutes }, '{minutes}m');
  };

  const formatMsLocalized = (value?: number, decimals = 1): string => {
    if (value === undefined || !Number.isFinite(value)) return '—';
    return t('observability.metrics.msValue', { value: value.toFixed(decimals) }, '{value} ms');
  };

  const formatRelativeTimeLocalized = (iso?: string): string => {
    if (!iso) return '—';
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (diffSec < 60) {
      return t('observability.metrics.secondsAgo', { count: diffSec }, '{count}s ago');
    }
    if (diffSec < 3600) {
      return t('observability.metrics.minutesAgo', { count: Math.floor(diffSec / 60) }, '{count}m ago');
    }
    return t('observability.metrics.hoursAgo', { count: Math.floor(diffSec / 3600) }, '{count}h ago');
  };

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

  const requestsLabel = t('observability.metrics.seriesRequests', undefined, 'Requests');
  const errorsLabel = t('observability.metrics.seriesErrors', undefined, 'Errors');

  const trafficSeries = React.useMemo(() => {
    const reqs = sanitizeSeries(requestsHistory.data);
    const errs = sanitizeSeries(errorsHistory.data);
    const out: Array<{ time: string; type: string; value: number }> = [];
    for (let i = 0; i < reqs.length; i++) {
      const point = reqs[i]!;
      const prev = i > 0 ? reqs[i - 1]!.value : point.value;
      out.push({
        time: shortTime(point.timestamp),
        type: requestsLabel,
        value: i === 0 ? 0 : Math.max(0, point.value - prev),
      });
    }
    for (let i = 0; i < errs.length; i++) {
      const point = errs[i]!;
      const prev = i > 0 ? errs[i - 1]!.value : point.value;
      out.push({
        time: shortTime(point.timestamp),
        type: errorsLabel,
        value: i === 0 ? 0 : Math.max(0, point.value - prev),
      });
    }
    return out;
  }, [requestsHistory.data, errorsHistory.data, requestsLabel, errorsLabel]);

  const latencySeries = React.useMemo(() => {
    return sanitizeSeries(latencyHistory.data).map((point) => ({
      time: shortTime(point.timestamp),
      value: Number(point.value.toFixed(1)),
    }));
  }, [latencyHistory.data]);

  const requestsColor = palette.getColor(0);
  const errorsColor = palette.getColor(3);
  const trafficColorMap: Record<string, string> = {
    [requestsLabel]: requestsColor,
    [errorsLabel]: errorsColor,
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

  const showSecondsOnAxis = range === '1m' || range === '5m';

  const buildTimeAxis = (tickSet: Set<string>) => ({
    x: {
      tick: false,
      labelAutoRotate: false,
      labelAutoHide: true,
      labelFormatter: (v: string) => {
        if (!tickSet.has(v)) { return ''; }
        if (showSecondsOnAxis) { return v; }
        return typeof v === 'string' && v.length >= 8 ? v.slice(0, 5) : v;
      },
    },
    y: CHART_AXIS_CONFIG.y,
  });

  const services = React.useMemo<ServiceRow[]>(() => {
    const rows: ServiceRow[] = [];
    if (gwSnapshot) {
      rows.push({
        key: 'gateway',
        name: t('observability.metrics.serviceGateway', undefined, 'Gateway'),
        scope: 'platform',
        snapshot: gwSnapshot,
      });
    }
    if (restSnapshot) {
      rows.push({
        key: 'rest',
        name: t('observability.metrics.serviceProjectRest', undefined, 'Project REST'),
        scope: 'project',
        snapshot: restSnapshot,
      });
    }
    return rows;
  }, [gwSnapshot, restSnapshot, t]);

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
        <UIPageHeader title={t('observability.metrics.title', undefined, 'Metrics')} />
        <UIErrorState
          layout="panel"
          title={t('observability.metrics.unavailableTitle', undefined, 'Metrics unavailable')}
          description={
            metricsQuery.error instanceof Error
              ? metricsQuery.error.message
              : t('observability.metrics.unavailableDescription', undefined, 'Could not reach the project REST /metrics endpoint.')
          }
          onRetry={handleRefresh}
        />
      </UIPage>
    );
  }

  if (metricsQuery.isLoading || !data) {
    return (
      <UIPage>
        <UIPageHeader title={t('observability.metrics.title', undefined, 'Metrics')} />
        <UISkeletonDashboard
          metrics={4}
          chart
          tableRows={5}
          label={t('observability.metrics.loading', undefined, 'Loading metrics…')}
        />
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
    ...adapters
      .filter(([, a]) => !a.available)
      .map(([id]) => t('observability.metrics.adapterUnavailable', { id }, 'adapter:{id} unavailable')),
    ...upstreams
      .filter(([, u]) => u.status !== 'up' && u.status !== 'healthy')
      .map(([id, u]) => t('observability.metrics.upstreamStatus', { id, status: u.status }, 'upstream:{id} {status}')),
  ];

  const cacheStats = stateBrokerQuery.data;
  const namespaceEntries = Object.entries(cacheStats?.namespaces ?? {});
  const gatewayBase = sources.system.getBaseUrl().replace(/\/api\/v1\/?$/, '');
  const projectRestPrefix = projectId ? `${gatewayBase}/api/v1/projects/${projectId}/rest` : '';

  const scrapeEndpoints = [
    { label: t('observability.metrics.scrapeGatewayHealth', undefined, 'Gateway health'), url: `${gatewayBase}/health` },
    { label: t('observability.metrics.scrapeGatewayReadiness', undefined, 'Gateway readiness'), url: `${gatewayBase}/ready` },
    { label: t('observability.metrics.scrapeGatewayObsHealth', undefined, 'Gateway observability health'), url: `${gatewayBase}/observability/health` },
    { label: t('observability.metrics.scrapeGatewayProm', undefined, 'Gateway Prometheus metrics'), url: `${gatewayBase}/metrics` },
    ...(projectRestPrefix
      ? [
          { label: t('observability.metrics.scrapeRestProm', undefined, 'Project REST Prometheus metrics'), url: `${projectRestPrefix}/metrics` },
          { label: t('observability.metrics.scrapeRestObsHealth', undefined, 'Project REST observability health'), url: `${projectRestPrefix}/observability/health` },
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
            <h2 className={styles.surfaceTitle}>{t('observability.metrics.serviceProjectRest', undefined, 'Project REST')}</h2>
            <UIStatusMark
              tone={statusToTone(restSnapshot?.status ?? 'healthy')}
              label={localizeStatus(restSnapshot?.status ?? 'healthy')}
              muted
            />
          </div>
          <div className={styles.surfaceMeta}>
            <span>{t('observability.metrics.selectedProject', { name: activeProjectName }, 'Selected project · {name}')}</span>
          </div>
        </div>

        <dl className={styles.kpiStrip}>
          <div className={styles.kpiItem}>
            <dt className={styles.kpiLabel}>{t('observability.metrics.requests', undefined, 'Requests')}</dt>
            <dd className={styles.kpiValue}>{totalRequests.toLocaleString()}</dd>
            <span className={styles.kpiSub}>
              {t(
                'observability.metrics.okAndErrors',
                { ok: (data.requests?.success ?? 0).toLocaleString(), errors: totalErrors },
                '{ok} ok · {errors, plural, one {# error} other {# errors}}',
              )}
            </span>
          </div>
          <div className={styles.kpiItem}>
            <dt className={styles.kpiLabel}>{t('observability.metrics.errorRate', undefined, 'Error rate')}</dt>
            <dd className={`${styles.kpiValue} ${errorRate > 5 ? styles.toneError : totalErrors > 0 ? styles.toneWarning : ''}`}>
              {totalErrors > 0 && errorRate < 0.1 ? '<0.1' : errorRate.toFixed(1)}
              <span className={styles.kpiUnit}>%</span>
            </dd>
            <span className={styles.kpiSub}>
              {clientErrors.toLocaleString()} 4xx · {serverErrors.toLocaleString()} 5xx
            </span>
          </div>
          <div className={styles.kpiItem}>
            <dt className={styles.kpiLabel}>{t('observability.metrics.latencyP50', undefined, 'Latency p50')}</dt>
            <dd className={styles.kpiValue}>
              {data.latency.p50.toFixed(1)}
              <span className={styles.kpiUnit}>ms</span>
            </dd>
            <span className={styles.kpiSub}>
              {t(
                'observability.metrics.latencyPercentiles',
                {
                  p95: data.latency.p95.toFixed(1),
                  p99: data.latency.p99.toFixed(1),
                  min: data.latency.min.toFixed(1),
                  max: data.latency.max.toFixed(1),
                },
                'p95 {p95} · p99 {p99} · {min}–{max} ms',
              )}
            </span>
          </div>
          <div className={styles.kpiItem}>
            <dt className={styles.kpiLabel}>{t('observability.metrics.uptime', undefined, 'Uptime')}</dt>
            <dd className={styles.kpiValue}>{formatUptimeLocalized(data.uptime?.seconds)}</dd>
            <span className={styles.kpiSub}>
              {data.uptime?.lastRequest
                ? t(
                    'observability.metrics.lastRequestAgo',
                    { relative: formatRelativeTimeLocalized(data.uptime.lastRequest) },
                    'Last request {relative}',
                  )
                : data.uptime?.startTime
                  ? t(
                      'observability.metrics.startedAt',
                      { time: formatRelativeTimeLocalized(data.uptime.startTime) },
                      'Started {time}',
                    )
                  : t('observability.metrics.noRequestsYet', undefined, 'No requests yet')}
            </span>
          </div>
        </dl>

        <div className={styles.chartsGrid}>
          <div className={styles.chartBlock}>
            <div className={styles.chartHead}>
              <span>{t('observability.metrics.intervalRequestsErrors', undefined, 'Interval requests & errors')}</span>
              <span className={styles.chartLegend}>
                <span className={styles.legendItem}>
                  <span className={styles.legendDot} style={{ background: trafficColorMap[requestsLabel] }} />
                  {requestsLabel}
                </span>
                <span className={styles.legendItem}>
                  <span className={styles.legendDot} style={{ background: trafficColorMap[errorsLabel] }} />
                  {errorsLabel}
                </span>
              </span>
            </div>
            {requestsHistory.isError || errorsHistory.isError ? (
              <UIErrorState
                layout="panel"
                title={t('observability.metrics.trafficHistoryUnavailable', undefined, 'Traffic history unavailable')}
                description={t(
                  'observability.metrics.trafficHistoryDescription',
                  undefined,
                  'Could not load interval history from /observability/metrics/history.',
                )}
                onRetry={() => {
                  void requestsHistory.refetch();
                  void errorsHistory.refetch();
                }}
              />
            ) : trafficSeries.length === 0 ? (
              <div className={styles.chartEmpty}>
                {t('observability.metrics.noIntervalSamples', undefined, 'No interval samples recorded yet.')}
              </div>
            ) : (
              <UIAreaChart
                data={trafficSeries}
                xField="time"
                yField="value"
                colorField="type"
                colors={[requestsColor, errorsColor]}
                scale={{ color: { domain: [requestsLabel, errorsLabel], range: [requestsColor, errorsColor] } }}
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
              <span>{t('observability.metrics.averageLatency', undefined, 'Average latency (ms)')}</span>
              <span className={styles.muted}>{t('observability.metrics.window', { range }, 'Window: {range}')}</span>
            </div>
            {latencyHistory.isError ? (
              <UIErrorState
                layout="panel"
                title={t('observability.metrics.latencyHistoryUnavailable', undefined, 'Latency history unavailable')}
                description={t(
                  'observability.metrics.latencyHistoryDescription',
                  undefined,
                  'Could not load latency series from /observability/metrics/history.',
                )}
                onRetry={() => {
                  void latencyHistory.refetch();
                }}
              />
            ) : latencySeries.length === 0 ? (
              <div className={styles.chartEmpty}>
                {t('observability.metrics.noLatencySamples', undefined, 'No latency samples recorded yet.')}
              </div>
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
            <h2 className={styles.surfaceTitle}>{t('observability.metrics.platformFleet', undefined, 'Platform fleet')}</h2>
          </div>
          <div className={styles.surfaceMeta}>
            {adapters.length > 0 && (
              <UIStatusMark
                tone={adaptersOk === adapters.length ? 'success' : 'error'}
                label={t(
                  'observability.metrics.adaptersOk',
                  { ok: adaptersOk, total: adapters.length },
                  'Adapters {ok}/{total} ok',
                )}
                muted={adaptersOk === adapters.length}
              />
            )}
            {upstreams.length > 0 && (
              <UIStatusMark
                tone={upstreamsOk === upstreams.length ? 'success' : 'error'}
                label={t(
                  'observability.metrics.upstreamsUp',
                  { ok: upstreamsOk, total: upstreams.length },
                  'Upstreams {ok}/{total} up',
                )}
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
            <div className={styles.emptyLine}>
              {t('observability.metrics.noServiceSnapshots', undefined, 'No service health snapshots available.')}
            </div>
          ) : (
            services.map((row) => {
              const badChecks = row.snapshot.checks.filter((c) => c.status !== 'ok');
              const checkSummary =
                badChecks.length === 0
                  ? t(
                      'observability.metrics.checksOk',
                      { count: row.snapshot.checks.length, total: row.snapshot.checks.length },
                      '{count}/{total} checks ok',
                    )
                  : badChecks.map((c) => `${c.id}: ${c.status}`).join(' · ');
              return (
                <div key={row.key} className={styles.serviceRow}>
                  <div className={styles.serviceIdentity}>
                    <div className={styles.serviceNameLine}>
                      <UIStatusMark tone={statusToTone(row.snapshot.status)} />
                      <span className={styles.serviceName}>{row.name}</span>
                      <span className={styles.scopePill}>
                        {row.scope === 'platform'
                          ? t('observability.metrics.scopePlatform', undefined, 'platform')
                          : t('observability.metrics.scopeProject', undefined, 'project')}
                      </span>
                    </div>
                    <div className={styles.serviceSubLine}>
                      <span className={styles.serviceInstance}>{row.snapshot.instanceId}</span>
                      <span className={`${styles.serviceChecks} ${badChecks.length > 0 ? styles.toneWarning : ''}`}>
                        {checkSummary}
                      </span>
                    </div>
                  </div>
                  <div className={styles.serviceStat}>
                    <span className={styles.serviceStatLabel}>{t('observability.metrics.statCpu', undefined, 'CPU')}</span>
                    <span className={styles.serviceStatVal}>
                      {row.snapshot.snapshot?.cpuPercent !== undefined
                        ? `${row.snapshot.snapshot.cpuPercent.toFixed(1)}%`
                        : '—'}
                    </span>
                  </div>
                  <div className={styles.serviceStat}>
                    <span className={styles.serviceStatLabel}>{t('observability.metrics.statRssHeap', undefined, 'RSS / Heap')}</span>
                    <span className={styles.serviceStatVal}>
                      {formatBytes(row.snapshot.snapshot?.rssBytes)} / {formatBytes(row.snapshot.snapshot?.heapUsedBytes)}
                    </span>
                  </div>
                  <div className={styles.serviceStat}>
                    <span className={styles.serviceStatLabel}>{t('observability.metrics.statLag', undefined, 'Lag')}</span>
                    <span className={styles.serviceStatVal}>
                      {formatMsLocalized(row.snapshot.snapshot?.eventLoopLagMs)}
                    </span>
                  </div>
                  <div className={styles.serviceStat}>
                    <span className={styles.serviceStatLabel}>{t('observability.metrics.statOps', undefined, 'Ops')}</span>
                    <span className={styles.serviceStatVal}>
                      {row.snapshot.snapshot?.activeOperations ?? '—'}
                    </span>
                  </div>
                  <div className={styles.serviceStat}>
                    <span className={styles.serviceStatLabel}>{t('observability.metrics.statUptime', undefined, 'Uptime')}</span>
                    <span className={styles.serviceStatVal}>
                      {formatUptimeLocalized(row.snapshot.uptimeSec)}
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
              <h3 className={styles.subSectionTitle}>{t('observability.metrics.projectRuntimes', undefined, 'Project runtimes')}</h3>
              <span className={styles.subSectionMeta}>
                {runtimes ? `${runtimes.active} / ${runtimes.limit}` : '—'}
              </span>
            </div>
            {!runtimes || runtimes.runtimes.length === 0 ? (
              <div className={styles.emptyLine}>
                {t('observability.metrics.noWarmRuntimes', undefined, 'No warm project runtimes initialized.')}
              </div>
            ) : (
              <div>
                {runtimes.runtimes.map((rt) => (
                  <div key={rt.projectId} className={styles.compactRow}>
                    <span className={styles.compactLeft}>
                      <UIStatusMark tone={statusToTone(rt.state)} />
                      <span>{projectNames.get(rt.projectId) ?? rt.projectId}</span>
                    </span>
                    <span className={styles.compactMeta}>
                      <span>{t('observability.metrics.runtimeInflight', { count: rt.inflight }, 'inflight {count}')}</span>
                      <span>{t('observability.metrics.runtimeRestarts', { count: rt.restarts }, 'restarts {count}')}</span>
                      {rt.keptRunningSchedules !== undefined && rt.keptRunningSchedules > 0 && (
                        <span>{t('observability.metrics.runtimeSched', { count: rt.keptRunningSchedules }, 'sched {count}')}</span>
                      )}
                      <span>{formatRelativeTimeLocalized(rt.lastUsedAt)}</span>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div>
            <div className={styles.subSectionHeader}>
              <h3 className={styles.subSectionTitle}>{t('observability.metrics.stateBrokerCache', undefined, 'State Broker cache')}</h3>
              <span className={styles.subSectionMeta}>
                {cacheStats
                  ? t('observability.metrics.stateBrokerUp', { uptime: formatUptimeLocalized(cacheStats.uptime / 1000) }, 'up {uptime}')
                  : '—'}
              </span>
            </div>
            {stateBrokerQuery.isError ? (
              <div className={styles.emptyLine}>
                {t('observability.metrics.stateBrokerUnavailable', undefined, 'State Broker unavailable.')}
              </div>
            ) : !cacheStats ? (
              <UISkeletonKeyValue
                rows={2}
                bordered={false}
                label={t('observability.metrics.loading', undefined, 'Loading metrics…')}
              />
            ) : (
              <>
                <dl className={styles.cacheMiniGrid}>
                  <div>
                    <dt className={styles.cacheMiniLabel}>{t('observability.metrics.hitRate', undefined, 'Hit rate')}</dt>
                    <dd className={styles.cacheMiniValue} style={{ color: cacheToneColor(getCacheHitRateTone(cacheStats.hitRate)) }}>
                      {formatCacheHitRate(cacheStats.hitRate)}
                    </dd>
                  </div>
                  <div>
                    <dt className={styles.cacheMiniLabel}>{t('observability.metrics.entries', undefined, 'Entries')}</dt>
                    <dd className={styles.cacheMiniValue}>{formatInteger(cacheStats.totalEntries)}</dd>
                  </div>
                  <div>
                    <dt className={styles.cacheMiniLabel}>{t('observability.metrics.size', undefined, 'Size')}</dt>
                    <dd className={styles.cacheMiniValue}>{formatCacheSize(cacheStats.totalSize)}</dd>
                  </div>
                  <div>
                    <dt className={styles.cacheMiniLabel}>{t('observability.metrics.evictions', undefined, 'Evictions')}</dt>
                    <dd className={styles.cacheMiniValue} style={{ color: cacheToneColor(getCacheEvictionsTone(cacheStats.evictions)) }}>
                      {formatInteger(cacheStats.evictions)}
                    </dd>
                  </div>
                </dl>
                {namespaceEntries.length > 0 && (
                  <div className={styles.namespaceLine}>
                    {namespaceEntries.map(([name, info]) => (
                      <span key={name}>
                        {name} · {formatInteger(info.entries)} · {formatCacheSize(info.size)}
                      </span>
                    ))}
                  </div>
                )}
                {data.redis.lastStatus && (
                  <div className={styles.namespaceLine}>
                    <UIStatusMark
                      tone={data.redis.lastStatus.healthy ? 'success' : 'error'}
                      label={t('observability.metrics.redisLabel', { state: data.redis.lastStatus.state }, 'Redis {state}')}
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
            <h2 className={styles.surfaceTitle}>{t('observability.metrics.perPluginTraffic', undefined, 'Per-Plugin Traffic')}</h2>
          </div>
          <div className={styles.surfaceMeta}>
            <span>{t('observability.metrics.selectedProject', { name: activeProjectName }, 'Selected project · {name}')}</span>
          </div>
        </div>
        {(data.perPlugin ?? []).length === 0 ? (
          <div className={styles.emptyLine}>
            {t(
              'observability.metrics.noPluginTraffic',
              undefined,
              'No plugin REST traffic recorded since the REST process started.',
            )}
          </div>
        ) : (
          <div className={styles.tableWrap}>
            <UITable
              className={styles.flatTable}
              size="small"
              pagination={false}
              rowKey="pluginId"
              dataSource={data.perPlugin}
              columns={[
                {
                  key: 'pluginId',
                  title: t('observability.metrics.colPlugin', undefined, 'Plugin'),
                  dataIndex: 'pluginId',
                  render: (value: string) => <span className={`${styles.mono} ${styles.noBreakId}`}>{value}</span>,
                },
                {
                  key: 'requests',
                  title: t('observability.metrics.colRequests', undefined, 'Requests'),
                  dataIndex: 'requests',
                  align: 'right',
                  render: (value: number) => <span className={styles.num}>{value.toLocaleString()}</span>,
                },
                {
                  key: 'errors',
                  title: t('observability.metrics.colErrors', undefined, 'Errors'),
                  dataIndex: 'errors',
                  align: 'right',
                  render: (value: number) => (
                    <span className={`${styles.num} ${value > 0 ? styles.toneError : ''}`}>
                      {value.toLocaleString()}
                    </span>
                  ),
                },
                {
                  key: 'errorRate',
                  title: t('observability.metrics.colErrorRate', undefined, 'Error rate'),
                  align: 'right',
                  render: (_: unknown, record: (typeof data.perPlugin)[number]) => {
                    const rate = record.requests > 0 ? (record.errors / record.requests) * 100 : 0;
                    return (
                      <span className={`${styles.num} ${rate > 5 ? styles.toneError : record.errors > 0 ? styles.toneWarning : ''}`}>
                        {record.errors > 0 && rate < 0.1 ? '<0.1%' : `${rate.toFixed(1)}%`}
                      </span>
                    );
                  },
                },
                {
                  key: 'avgLatency',
                  title: t('observability.metrics.colAvgLatency', undefined, 'Avg latency'),
                  align: 'right',
                  render: (_: unknown, record: (typeof data.perPlugin)[number]) => (
                    <span className={styles.num}>{formatMsLocalized(record.latency?.average)}</span>
                  ),
                },
                {
                  key: 'actions',
                  title: '',
                  align: 'right',
                  render: (_: unknown, record: (typeof data.perPlugin)[number]) => (
                    <UIButton
                      size="sm"
                      variant="text"
                      icon={<UIIcon name="scroll-text" size="xs" />}
                      onClick={() =>
                        openLogs({
                          plugin: record.pluginId,
                          ...(record.errors > 0 ? { level: 'error,fatal' } : {}),
                        })
                      }
                    >
                      {t('observability.metrics.logsArrow', undefined, 'Logs')}
                    </UIButton>
                  ),
                },
              ]}
            />
          </div>
        )}
      </section>

      <section className={styles.surface}>
        <div className={styles.surfaceHeader}>
          <div className={styles.surfaceTitleGroup}>
            <h2 className={styles.surfaceTitle}>{t('observability.metrics.topOperations', undefined, 'Top Operations & Routes')}</h2>
          </div>
          <div className={styles.surfaceMeta}>
            <span>{t('observability.metrics.mergedRestGateway', undefined, 'Merged REST & Gateway')}</span>
            {totalErrors > 0 && (
              <UIButton
                size="sm"
                variant="text"
                icon={<UIIcon name="scroll-text" size="xs" />}
                onClick={() => openLogs({ level: 'error,fatal' })}
              >
                {t('observability.metrics.viewErrorLogs', undefined, 'View error logs')}
              </UIButton>
            )}
          </div>
        </div>
        {operations.length === 0 ? (
          <div className={styles.emptyLine}>
            {t('observability.metrics.noOperations', undefined, 'No operations recorded yet.')}
          </div>
        ) : (
          <div className={styles.tableWrap}>
            <UITable
              className={styles.flatTable}
              size="small"
              pagination={false}
              rowKey="key"
              dataSource={operations.slice(0, 20)}
              columns={[
                {
                  key: 'operation',
                  title: t('observability.metrics.colOperation', undefined, 'Operation'),
                  dataIndex: 'operation',
                  render: (value: string) => <span className={styles.mono}>{value}</span>,
                },
                {
                  key: 'source',
                  title: t('observability.metrics.colSource', undefined, 'Source'),
                  dataIndex: 'source',
                  render: (value: string) => <span className={styles.sourcePill}>{value}</span>,
                },
                {
                  key: 'count',
                  title: t('observability.metrics.colRequests', undefined, 'Requests'),
                  dataIndex: 'count',
                  align: 'right',
                  render: (value: number) => <span className={styles.num}>{value.toLocaleString()}</span>,
                },
                {
                  key: 'errors',
                  title: t('observability.metrics.colErrors', undefined, 'Errors'),
                  dataIndex: 'errors',
                  align: 'right',
                  render: (value: number) => (
                    <span className={`${styles.num} ${value > 0 ? styles.toneError : ''}`}>
                      {value.toLocaleString()}
                    </span>
                  ),
                },
                {
                  key: 'avgDurationMs',
                  title: t('observability.metrics.colAvgLatency', undefined, 'Avg latency'),
                  dataIndex: 'avgDurationMs',
                  align: 'right',
                  render: (value: number) => <span className={styles.num}>{formatMsLocalized(value)}</span>,
                },
                {
                  key: 'actions',
                  title: '',
                  align: 'right',
                  render: (_: unknown, row: (typeof operations)[number]) => (
                    <UIButton
                      size="sm"
                      variant="text"
                      icon={<UIIcon name="scroll-text" size="xs" />}
                      onClick={() => openLogs({ search: cleanOperationForSearch(row.operation) })}
                    >
                      {t('observability.metrics.logsArrow', undefined, 'Logs')}
                    </UIButton>
                  ),
                },
              ]}
            />
          </div>
        )}
      </section>

      {(Object.keys(data.errors?.byStatusCode ?? {}).length > 0 || data.pluginMounts) && (
        <section className={styles.surface}>
          <div className={styles.fleetSubGrid} style={{ paddingTop: 0 }}>
            {Object.keys(data.errors?.byStatusCode ?? {}).length > 0 && (
              <div>
                <div className={styles.subSectionHeader}>
                  <h3 className={styles.subSectionTitle}>{t('observability.metrics.httpErrorCodes', undefined, 'HTTP error codes')}</h3>
                </div>
                {Object.entries(data.errors.byStatusCode)
                  .sort(([a], [b]) => Number(b) - Number(a))
                  .map(([code, count]) => (
                    <div key={code} className={styles.compactRow}>
                      <span className={styles.compactLeft}>
                        <UIStatusMark tone={Number(code) >= 500 ? 'error' : 'warning'} />
                        <span className={styles.mono}>HTTP {code}</span>
                      </span>
                      <span className={styles.compactMeta}>{count.toLocaleString()}</span>
                    </div>
                  ))}
              </div>
            )}

            {data.pluginMounts && (
              <div>
                <div className={styles.subSectionHeader}>
                  <h3 className={styles.subSectionTitle}>{t('observability.metrics.pluginMounts', undefined, 'Plugin mounts')}</h3>
                  <span className={styles.subSectionMeta}>{t('observability.metrics.lastMountRun', undefined, 'Last mount run')}</span>
                </div>
                <dl className={styles.cacheMiniGrid}>
                  <div>
                    <dt className={styles.cacheMiniLabel}>{t('observability.metrics.total', undefined, 'Total')}</dt>
                    <dd className={styles.cacheMiniValue}>{data.pluginMounts.total.toLocaleString()}</dd>
                  </div>
                  <div>
                    <dt className={styles.cacheMiniLabel}>{t('observability.metrics.succeeded', undefined, 'Succeeded')}</dt>
                    <dd className={styles.cacheMiniValue}>{data.pluginMounts.succeeded.toLocaleString()}</dd>
                  </div>
                  <div>
                    <dt className={styles.cacheMiniLabel}>{t('observability.metrics.failed', undefined, 'Failed')}</dt>
                    <dd className={`${styles.cacheMiniValue} ${data.pluginMounts.failed > 0 ? styles.toneError : ''}`}>
                      {data.pluginMounts.failed.toLocaleString()}
                    </dd>
                  </div>
                  <div>
                    <dt className={styles.cacheMiniLabel}>{t('observability.metrics.elapsed', undefined, 'Elapsed')}</dt>
                    <dd className={styles.cacheMiniValue}>
                      {t('observability.metrics.msValue', { value: Math.round(data.pluginMounts.elapsedMs) }, '{value} ms')}
                    </dd>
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
            <h2 className={styles.surfaceTitle}>{t('observability.metrics.perTenantMetrics', undefined, 'Per-Tenant Metrics')}</h2>
          </div>
          <div className={styles.tableWrap}>
            <UITable
              className={styles.flatTable}
              size="small"
              pagination={false}
              rowKey="tenantId"
              dataSource={data.perTenant}
              columns={[
                {
                  key: 'tenantId',
                  title: t('observability.metrics.colTenant', undefined, 'Tenant'),
                  dataIndex: 'tenantId',
                  render: (value: string) => <span className={styles.mono}>{value}</span>,
                },
                {
                  key: 'requests',
                  title: t('observability.metrics.colRequests', undefined, 'Requests'),
                  dataIndex: 'requests',
                  align: 'right',
                  render: (value: number) => <span className={styles.num}>{value.toLocaleString()}</span>,
                },
                {
                  key: 'errors',
                  title: t('observability.metrics.colErrors', undefined, 'Errors'),
                  dataIndex: 'errors',
                  align: 'right',
                  render: (value: number) => <span className={styles.num}>{value.toLocaleString()}</span>,
                },
                {
                  key: 'avgLatency',
                  title: t('observability.metrics.colAvgLatency', undefined, 'Avg latency'),
                  align: 'right',
                  render: (_: unknown, item: NonNullable<typeof data.perTenant>[number]) => (
                    <span className={styles.num}>{formatMsLocalized(item.latency?.average)}</span>
                  ),
                },
              ]}
            />
          </div>
        </section>
      )}
    </div>
  );

  return (
    <UIPage>
      <UIPageHeader
        title={t('observability.metrics.title', undefined, 'Metrics')}
        description={t('observability.metrics.description', undefined, 'Project REST throughput, latency, and platform fleet health')}
        actions={
          <div className={styles.headerActions}>
            <UISegmented
              value={range}
              onChange={(value) => setRange(value as TimeRange)}
              options={rangeOptions}
            />
            <UIButton variant="text" onClick={() => setEndpointsOpen(true)}>
              {t('observability.metrics.endpoints', undefined, 'Endpoints')}
            </UIButton>
            <UIButton
              variant="text"
              icon={<UIIcon name="ReloadOutlined" />}
              loading={metricsQuery.isFetching}
              onClick={handleRefresh}
            >
              {t('observability.metrics.refresh', undefined, 'Refresh')}
            </UIButton>
            <UIButton onClick={() => openLogs({})}>
              {t('observability.metrics.viewLogs', undefined, 'View Logs')}
            </UIButton>
          </div>
        }
        tabs={
          <UITabs
            syncUrl="search"
            items={[
              { key: 'overview', label: t('observability.metrics.tabOverview', undefined, 'Overview'), children: overviewTab },
              { key: 'routes', label: t('observability.metrics.tabRoutes', undefined, 'Plugins & Operations'), children: pluginsTab },
            ]}
          />
        }
      />

      <UIDrawer
        open={endpointsOpen}
        onClose={() => setEndpointsOpen(false)}
        width={520}
        title={t('observability.metrics.endpoints', undefined, 'Endpoints')}
      >
        <div>
          <div className={styles.muted}>
            {gwSnapshot?.schema ?? restSnapshot?.schema ?? 'kb.observability/1'} · v
            {gwSnapshot?.contractVersion ?? restSnapshot?.contractVersion ?? '1.0'}
          </div>
          <div className={styles.drawerSectionHeading}>
            {t('observability.metrics.canonicalUrlsHeading', undefined, 'Canonical scrape & health URLs')}
          </div>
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
              <div className={styles.drawerSectionHeading}>
                {t('observability.metrics.advertisedCapabilities', undefined, 'Advertised capabilities')}
              </div>
              <div className={styles.capabilitiesText}>{capabilities.join(' · ')}</div>
            </>
          )}
        </div>
      </UIDrawer>
    </UIPage>
  );
}
