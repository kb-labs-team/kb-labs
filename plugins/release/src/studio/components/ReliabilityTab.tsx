/**
 * Reliability tab — honest, calm release reliability analytics:
 *   - UIFilterBar (window 7d/30d/90d, channel/operation/track filters, quiet Sync action)
 *   - Honest storage/sample-size/stale notices (no fabricated zeros, no composite score)
 *   - Responsive 4-col / 2×2 KPI grid (zero orphan dividers) with denominators & deltas
 *   - Explicit CFR scope (`Production only` / `All runs`) + clean Rollbacks copy
 *   - Interactive click-to-filter on matrix rows and Failure Taxonomy bars
 *   - Recent executions capped at 6 + "Show all (N)" opening ReleaseExecutionDrawer
 */

import * as React from 'react';
import { useNavigate } from 'react-router-dom';
import {
  MEDIA_QUERIES,
  UIAlert,
  UIButton,
  UIChartCard,
  UIEmptyState,
  UIErrorState,
  UIFilterBar,
  UIIcon,
  UISegmented,
  UISelect,
  UISkeletonDashboard,
  UISkeletonList,
  UIStatusMark,
  UITable,
  UITag,
  UITimestamp,
  formatErrorMessage,
  useAsyncAction,
  useData,
  useMediaQuery,
  useMutateData,
  usePluginI18n,
  type UITableColumn,
} from '@kb-labs/sdk/studio';
import type {
  FailureTaxonomyItem,
  ReliabilityAnalyticsResponse,
  ReliabilityChannel,
  ReliabilityExecutionDetail,
  ReliabilityMatrixRow,
  ReliabilitySyncRequest,
  ReliabilitySyncResponse,
  ReliabilityWindow,
  ReleaseFailureClass,
  ReleaseOperation,
  ReleaseTrack,
} from '../../contracts/schema/reliability.schema.js';
import {
  extractReleaseSloSlice,
  failureClassBarColor,
  failureClassTagVariant,
  formatDeltaBadge,
  formatRatePercent,
  formatRateWithDenominator,
  formatRollbackSummary,
  outcomeTone,
  type ReleaseSloSnapshotInput,
  type ReleaseSloStatus,
} from './reliability-logic';
import { ReleaseExecutionDrawer } from './ReleaseExecutionDrawer';
import {
  channelSemanticVariant,
  formatReleaseDuration,
  formatVersionDisplay,
} from './release-ui-logic';

const DEFAULT_VISIBLE_EXECUTIONS = 6;

const OPERATIONS: ReleaseOperation[] = [
  'plan',
  'build',
  'verify',
  'stage',
  'publish',
  'promote',
  'smoke',
  'rollback',
  'train',
];

const TRACKS: ReleaseTrack[] = [
  'npm',
  'images',
  'binaries',
  'native',
  'marketplace',
  'platform',
  'other',
];

const CHANNELS: ReliabilityChannel[] = ['stable', 'canary', 'rc', 'candidate'];

type KpiTone = 'default' | 'success' | 'warning' | 'error' | 'muted';

interface KpiItem {
  key: string;
  label: string;
  value: string;
  tone: KpiTone;
  hint?: string;
}

export function ReliabilityTab() {
  const { t, locale } = usePluginI18n('@kb-labs/release');
  const navigate = useNavigate();
  const isMobile = useMediaQuery(MEDIA_QUERIES.mobile, false);

  const [windowRange, setWindowRange] = React.useState<ReliabilityWindow>('30d');
  const [channel, setChannel] = React.useState<ReliabilityChannel | undefined>(undefined);
  const [operation, setOperation] = React.useState<ReleaseOperation | undefined>(undefined);
  const [track, setTrack] = React.useState<ReleaseTrack | undefined>(undefined);
  const [failureClassFilter, setFailureClassFilter] = React.useState<ReleaseFailureClass | undefined>(undefined);
  const [showAllExecutions, setShowAllExecutions] = React.useState(false);
  const [selectedExecution, setSelectedExecution] = React.useState<ReliabilityExecutionDetail | null>(null);

  const queryParams = React.useMemo(() => {
    const params = new URLSearchParams({ window: windowRange, limit: '60' });
    if (channel) { params.set('channel', channel); }
    if (operation) { params.set('operation', operation); }
    if (track) { params.set('track', track); }
    return params.toString();
  }, [windowRange, channel, operation, track]);

  const {
    data,
    isLoading,
    error,
    refetch,
  } = useData<ReliabilityAnalyticsResponse>(`/v1/plugins/release/reliability?${queryParams}`);

  const { data: ciOverview, isLoading: ciOverviewLoading, error: ciOverviewError } = useData<{ slo?: ReleaseSloSnapshotInput | null }>(
    '/v1/plugins/qa/ci/overview',
  );
  const releaseSlo = React.useMemo(
    () => extractReleaseSloSlice(ciOverview?.slo),
    [ciOverview?.slo],
  );

  const sloStatusLabel = React.useCallback(
    (status: ReleaseSloStatus) => {
      const fallbacks: Record<ReleaseSloStatus, string> = {
        GREEN: 'Healthy',
        WARN: 'Warning',
        BREACH: 'Breach',
        NO_DATA: 'No data',
      };
      return t(`reliability.slo.status.${status}`, undefined, fallbacks[status]);
    },
    [t],
  );

  const sloStatusVariant = (status: ReleaseSloStatus): 'success' | 'warning' | 'error' | 'default' => {
    switch (status) {
      case 'GREEN':
        return 'success';
      case 'WARN':
        return 'warning';
      case 'BREACH':
        return 'error';
      default:
        return 'default';
    }
  };

  const { mutateAsync: triggerSync } = useMutateData<ReliabilitySyncRequest, ReliabilitySyncResponse>(
    '/v1/plugins/release/reliability/sync',
    'POST',
  );

  const syncAction = useAsyncAction(
    async () => {
      const res = await triggerSync({ limit: 60 });
      await refetch();
      return res;
    },
    {
      errorMode: 'inline',
      successMessage: (res) =>
        res.storageStatus === 'unavailable'
          ? t('reliability.state.unavailableTitle', undefined, 'Storage unavailable')
          : t(
              'reliability.syncSuccess',
              { count: res.executionsSynced },
              '{count, plural, =0 {Synced 0 executions} one {Synced # execution} other {Synced # executions}}',
            ),
    },
  );

  const failureClassLabel = React.useCallback(
    (fc: ReleaseFailureClass) => {
      const fallbacks: Record<ReleaseFailureClass, string> = {
        'package-content': 'Package content',
        'ci-infrastructure': 'CI infrastructure',
        environment: 'Environment',
        'policy-gate': 'Policy gate',
        'suspected-flake': 'Suspected flake',
        'test-harness': 'Test harness',
        unknown: 'Unknown',
      };
      return t(`reliability.failureClass.${fc}`, undefined, fallbacks[fc]);
    },
    [t],
  );

  const operationLabel = React.useCallback(
    (op: ReleaseOperation) => {
      const fallbacks: Record<ReleaseOperation, string> = {
        plan: 'Plan',
        build: 'Build',
        verify: 'Verify',
        stage: 'Stage',
        publish: 'Publish',
        promote: 'Promote',
        smoke: 'Smoke',
        rollback: 'Rollback',
        train: 'Train',
        unknown: 'Other',
      };
      return t(`reliability.operation.${op}`, undefined, fallbacks[op]);
    },
    [t],
  );

  const trackLabel = React.useCallback(
    (tr: ReleaseTrack) => {
      const fallbacks: Record<ReleaseTrack, string> = {
        npm: 'npm',
        images: 'Containers',
        binaries: 'Binaries',
        native: 'Native',
        marketplace: 'Marketplace',
        platform: 'Platform',
        other: 'Other',
      };
      return t(`reliability.track.${tr}`, undefined, fallbacks[tr]);
    },
    [t],
  );

  const outcomeLabel = React.useCallback(
    (outcome: ReliabilityExecutionDetail['finalOutcome']) => {
      const fallbacks: Record<ReliabilityExecutionDetail['finalOutcome'], string> = {
        success: 'Succeeded',
        failure: 'Failed',
        cancelled: 'Cancelled',
        timed_out: 'Timed out',
        skipped: 'Skipped',
        in_progress: 'In progress',
        unknown: 'Unknown',
      };
      return t(`reliability.outcome.${outcome}`, undefined, fallbacks[outcome]);
    },
    [t],
  );

  const channelLabel = React.useCallback(
    (ch: ReliabilityChannel) => {
      const fallbacks: Record<ReliabilityChannel, string> = {
        stable: 'Stable',
        canary: 'Canary',
        rc: 'RC',
        candidate: 'Candidate',
        unknown: 'Other',
      };
      return t(`versions.channel.${ch}`, undefined, fallbacks[ch]);
    },
    [t],
  );

  const activeFilterCount =
    Number(Boolean(channel)) +
    Number(Boolean(operation)) +
    Number(Boolean(track)) +
    Number(Boolean(failureClassFilter));

  const resetFilters = () => {
    setChannel(undefined);
    setOperation(undefined);
    setTrack(undefined);
    setFailureClassFilter(undefined);
    setShowAllExecutions(false);
  };

  const handleMatrixRowClick = (row: ReliabilityMatrixRow) => {
    const isSame = operation === row.operation && track === row.track;
    if (isSame) {
      setOperation(undefined);
      setTrack(undefined);
    } else {
      setOperation(row.operation);
      setTrack(row.track);
    }
    setShowAllExecutions(false);
  };

  const handleTaxonomyClick = (fc: ReleaseFailureClass) => {
    setFailureClassFilter((prev) => (prev === fc ? undefined : fc));
    setShowAllExecutions(false);
  };

  const metricsItems = React.useMemo<KpiItem[]>(() => {
    const m = data?.metrics;
    const d = data?.deltas;
    if (!m) {
      return [
        { key: 'firstPass', label: t('reliability.metric.firstPass', undefined, 'First-pass success'), value: '—', tone: 'muted' },
        { key: 'effective', label: t('reliability.metric.effective', undefined, 'Effective success'), value: '—', tone: 'muted' },
        { key: 'retry', label: t('reliability.metric.retryRecovery', undefined, 'Retry recovery'), value: '—', tone: 'muted' },
        { key: 'duration', label: t('reliability.metric.duration', undefined, 'Median duration'), value: '—', tone: 'muted' },
      ];
    }

    const firstDelta = formatDeltaBadge(d?.firstPassSuccessRate);
    const effDelta = formatDeltaBadge(d?.effectiveSuccessRate);
    const retryDelta = formatDeltaBadge(d?.retryRecoveryRate);
    const durValue = m.medianMs !== null ? formatReleaseDuration(m.medianMs, locale) : '—';
    const p95Hint = m.p95Ms !== null ? `p95 ${formatReleaseDuration(m.p95Ms, locale)}` : undefined;

    return [
      {
        key: 'firstPass',
        label: t('reliability.metric.firstPass', undefined, 'First-pass success'),
        value: formatRatePercent(m.firstPassSuccessRate),
        tone:
          m.firstPassSuccessRate.value === null
            ? 'muted'
            : m.firstPassSuccessRate.value >= 0.85
              ? 'success'
              : m.firstPassSuccessRate.value >= 0.5
                ? 'warning'
                : 'error',
        hint: [formatRateWithDenominator(m.firstPassSuccessRate), firstDelta ? `Δ ${firstDelta}` : null]
          .filter(Boolean)
          .join(' · '),
      },
      {
        key: 'effective',
        label: t('reliability.metric.effective', undefined, 'Effective success'),
        value: formatRatePercent(m.effectiveSuccessRate),
        tone:
          m.effectiveSuccessRate.value === null
            ? 'muted'
            : m.effectiveSuccessRate.value >= 0.85
              ? 'success'
              : m.effectiveSuccessRate.value >= 0.7
                ? 'warning'
                : 'error',
        hint: [formatRateWithDenominator(m.effectiveSuccessRate), effDelta ? `Δ ${effDelta}` : null]
          .filter(Boolean)
          .join(' · '),
      },
      {
        key: 'retry',
        label: t('reliability.metric.retryRecovery', undefined, 'Retry recovery'),
        value: formatRatePercent(m.retryRecoveryRate),
        tone: m.retryRecoveryRate.value === null ? 'muted' : 'default',
        hint: [formatRateWithDenominator(m.retryRecoveryRate), retryDelta ? `Δ ${retryDelta}` : null]
          .filter(Boolean)
          .join(' · '),
      },
      {
        key: 'duration',
        label: t('reliability.metric.duration', undefined, 'Median duration'),
        value: durValue,
        tone: durValue === '—' ? 'muted' : 'default',
        hint: [p95Hint, m.maxMs !== null ? `max ${formatReleaseDuration(m.maxMs, locale)}` : null]
          .filter(Boolean)
          .join(' · ') || undefined,
      },
    ];
  }, [data?.metrics, data?.deltas, t, locale]);

  const matrixColumns: UITableColumn<ReliabilityMatrixRow>[] = [
    {
      key: 'operation',
      title: t('reliability.col.operation', undefined, 'Operation'),
      dataIndex: 'operation',
      width: 120,
      render: (op: ReleaseOperation) => operationLabel(op),
    },
    {
      key: 'track',
      title: t('reliability.col.track', undefined, 'Track'),
      dataIndex: 'track',
      width: 140,
      render: (tr: ReleaseTrack) => <UITag>{trackLabel(tr)}</UITag>,
    },
    {
      key: 'sampleSize',
      title: t('reliability.col.runs', undefined, 'Runs'),
      dataIndex: 'sampleSize',
      width: 68,
      render: (n: number) => <span className="kb-rel-mono">{n}</span>,
    },
    {
      key: 'firstPass',
      title: t('reliability.col.firstPass', undefined, 'First-pass'),
      width: 112,
      render: (_, row) => (
        <span className="kb-rel-mono">{formatRateWithDenominator(row.firstPassSuccessRate)}</span>
      ),
    },
    {
      key: 'effective',
      title: t('reliability.col.effective', undefined, 'Effective'),
      width: 112,
      render: (_, row) => (
        <span className="kb-rel-mono">{formatRateWithDenominator(row.effectiveSuccessRate)}</span>
      ),
    },
    {
      key: 'recovered',
      title: t('reliability.col.recovered', undefined, 'Recovered'),
      dataIndex: 'recoveredCount',
      width: 84,
      render: (n: number) => <span className="kb-rel-mono">{n}</span>,
    },
    {
      key: 'duration',
      title: t('reliability.col.medianP95', undefined, 'Median / p95'),
      width: 140,
      render: (_, row) => (
        <span className="kb-rel-mono">
          {formatReleaseDuration(row.medianMs, locale)} / {formatReleaseDuration(row.p95Ms, locale)}
        </span>
      ),
    },
    {
      key: 'topFailure',
      title: t('reliability.col.topFailure', undefined, 'Top failure'),
      width: 156,
      render: (_, row) =>
        row.topFailureClass ? (
          <UITag variant={failureClassTagVariant(row.topFailureClass)}>
            {failureClassLabel(row.topFailureClass)}
          </UITag>
        ) : (
          <span className="kb-rel-row-scope">—</span>
        ),
    },
  ];

  const taxonomy: FailureTaxonomyItem[] = data?.failureTaxonomy ?? [];
  const allExecutions: ReliabilityExecutionDetail[] = data?.executions ?? [];
  const executions = React.useMemo(
    () =>
      failureClassFilter
        ? allExecutions.filter(
            (exec) =>
              exec.failureClass === failureClassFilter ||
              exec.attempts.some((att) => att.failureClass === failureClassFilter),
          )
        : allExecutions,
    [allExecutions, failureClassFilter],
  );
  const visibleExecutions = showAllExecutions
    ? executions
    : executions.slice(0, DEFAULT_VISIBLE_EXECUTIONS);

  const cfrScopeValue = data?.cfrScope ?? 'production';
  const cfrScopeLabel =
    cfrScopeValue === 'all'
      ? t('reliability.cfrScope.all', undefined, 'All runs')
      : t('reliability.cfrScope.production', undefined, 'Production only');

  const filterBar = (
    <UIFilterBar
      primary={
        <UISegmented
          size="small"
          value={windowRange}
          onChange={(val) => {
            setWindowRange(val as ReliabilityWindow);
            setShowAllExecutions(false);
          }}
          options={[
            { label: t('reliability.window.7d', undefined, '7d'), value: '7d' },
            { label: t('reliability.window.30d', undefined, '30d'), value: '30d' },
            { label: t('reliability.window.90d', undefined, '90d'), value: '90d' },
          ]}
        />
      }
      secondary={
        <>
          <UISelect
            allowClear
            size="small"
            style={{ minWidth: 132 }}
            placeholder={t('reliability.filter.channel', undefined, 'Channel')}
            value={channel}
            onChange={(val) => {
              setChannel((val as ReliabilityChannel) || undefined);
              setShowAllExecutions(false);
            }}
            options={CHANNELS.map((c) => ({
              label: channelLabel(c),
              value: c,
            }))}
          />
          <UISelect
            allowClear
            size="small"
            style={{ minWidth: 148 }}
            placeholder={t('reliability.filter.operation', undefined, 'Operation')}
            value={operation}
            onChange={(val) => {
              setOperation((val as ReleaseOperation) || undefined);
              setShowAllExecutions(false);
            }}
            options={OPERATIONS.map((op) => ({ label: operationLabel(op), value: op }))}
          />
          <UISelect
            allowClear
            size="small"
            style={{ minWidth: 168 }}
            placeholder={t('reliability.filter.track', undefined, 'Track')}
            value={track}
            onChange={(val) => {
              setTrack((val as ReleaseTrack) || undefined);
              setShowAllExecutions(false);
            }}
            options={TRACKS.map((tr) => ({ label: trackLabel(tr), value: tr }))}
          />
        </>
      }
      activeFilterCount={activeFilterCount}
      showDesktopReset
      onReset={resetFilters}
      meta={
        data?.lastSyncedAt ? (
          <span>
            {t('reliability.syncedPrefix', undefined, 'Synced')}{' '}
            <UITimestamp value={data.lastSyncedAt} mode="relative" />
          </span>
        ) : (
          <span>{t('reliability.neverSynced', undefined, 'Not synced yet')}</span>
        )
      }
      actions={
        <UIButton
          size="small"
          loading={syncAction.isPending}
          onClick={() => void syncAction.run()}
        >
          {t('reliability.sync', undefined, 'Sync')}
        </UIButton>
      }
    />
  );

  if (isLoading && !data) {
    return (
      <div className="kb-rel-stack">
        {filterBar}
        <UISkeletonDashboard
          metrics={4}
          chart={false}
          tableRows={4}
          label={t('common.loading', undefined, 'Loading')}
        />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="kb-rel-stack">
        {filterBar}
        <UIErrorState
          layout="panel"
          title={t('reliability.error.title', undefined, 'Could not load reliability data')}
          description={formatErrorMessage(error)}
          showRetry
          retryText={t('common.retry', undefined, 'Retry')}
          onRetry={() => void refetch()}
        />
      </div>
    );
  }

  return (
    <div className="kb-rel-stack">
      {filterBar}

      {syncAction.error && (
        <UIAlert
          variant="error"
          showIcon
          message={t('reliability.syncErrorTitle', undefined, 'Sync failed')}
          description={formatErrorMessage(syncAction.error)}
          action={
            <UIButton size="small" onClick={() => void syncAction.run()}>
              {t('common.retry', undefined, 'Retry')}
            </UIButton>
          }
        />
      )}

      {/* Honest storage / sample-size / staleness banners */}
      {data?.storageStatus === 'unavailable' && (
        <UIAlert
          variant="warning"
          showIcon
          message={t('reliability.state.unavailableTitle', undefined, 'Reliability storage unavailable')}
          description={t(
            'reliability.state.unavailableDesc',
            undefined,
            'Configure documentDatabase to collect authoritative attempt-level history. No file-cache fallback or fabricated zeros are shown.',
          )}
        />
      )}

      {data?.storageStatus === 'available' && data.healthState === 'insufficient-data' && (
        <UIAlert
          variant="info"
          showIcon
          message={t(
            'reliability.state.insufficientTitle',
            { count: data.sampleSize, min: data.minSampleSize },
            `Insufficient sample size (n=${data.sampleSize}, minimum ${data.minSampleSize})`,
          )}
          description={t(
            'reliability.state.insufficientDesc',
            undefined,
            'Rates below reflect exact observed counts. Sync more runs or widen the window before drawing trend conclusions.',
          )}
        />
      )}

      {data?.storageStatus === 'available' && data.stale && (
        <UIAlert
          variant="warning"
          showIcon
          message={t('reliability.state.staleTitle', undefined, 'Data may be stale')}
          description={
            data.lastSyncedAt
              ? t('reliability.state.staleDescAge', undefined, 'Last sync was more than 24 hours ago. Run Sync to refresh attempt-level history.')
              : t('reliability.state.staleDescNever', undefined, 'No sync has been recorded yet. Run Sync to ingest local and CI executions.')
          }
        />
      )}

      {/* Responsive 4-col / 2×2 KPI grid (zero orphan dividers) */}
      <section
        className="kb-rel-kpi-grid"
        aria-label={t('page.reliability.title', undefined, 'Reliability')}
      >
        {metricsItems.map((item) => (
          <div key={item.key} className="kb-rel-kpi-cell" title={item.hint}>
            <span className={`kb-rel-kpi-value${item.tone !== 'default' ? ` kb-rel-kpi-value--${item.tone}` : ''}`}>
              {item.value}
            </span>
            <span className="kb-rel-kpi-label">{item.label}</span>
            {item.hint && <span className="kb-rel-kpi-hint">{item.hint}</span>}
          </div>
        ))}
      </section>

      {/* Explicit denominator, CFR scope & clean rollback summary line */}
      {data?.metrics && (
        <div className="kb-rel-inline-meta kb-rel-approval-desc">
          <span>
            {t(
              'reliability.denominatorsLineClean',
              {
                n: data.metrics.sampleSize,
                cfr: formatRateWithDenominator(data.metrics.changeFailureRate),
                cfrScope: cfrScopeLabel,
                rollbacks: formatRollbackSummary(
                  data.metrics.rollbackCount,
                  data.metrics.rollbackSuccessRate,
                  locale,
                ),
              },
              `n=${data.metrics.sampleSize} · Change failure ${formatRateWithDenominator(data.metrics.changeFailureRate)} (${cfrScopeLabel}) · ${formatRollbackSummary(data.metrics.rollbackCount, data.metrics.rollbackSuccessRate, locale)}`,
            )}
          </span>
          <div className="kb-rel-header-actions">
            {data.repo && <span className="kb-rel-mono">{data.repo}</span>}
            <UIButton
              variant="text"
              size="sm"
              icon={<UIIcon name="settings" size="xs" />}
              onClick={() => navigate('/p/release/settings')}
            >
              {t('reliability.configureRules', undefined, 'Configure rules')}
            </UIButton>
          </div>
        </div>
      )}

      {/* Per-(operation × track) UITable — click row to filter */}
      <section className="kb-rel-surface">
        <div className="kb-rel-surface-header">
          <div className="kb-rel-surface-title-group">
            <h2 className="kb-rel-surface-title">
              {t('reliability.slo.title', undefined, 'Release SLOs')}
            </h2>
            {releaseSlo && (
              <span className="kb-rel-surface-count">
                {t(
                  'reliability.slo.window',
                  { days: releaseSlo.windowDays },
                  '{days}d window',
                )}
              </span>
            )}
          </div>
          {releaseSlo && (
            <div className="kb-rel-header-actions">
              <UITag variant={sloStatusVariant(releaseSlo.overallStatus)}>
                {sloStatusLabel(releaseSlo.overallStatus)}
              </UITag>
              <UITimestamp value={releaseSlo.generatedAt} mode="relative" />
            </div>
          )}
        </div>

        {ciOverviewLoading ? (
          <UISkeletonList rows={3} />
        ) : ciOverviewError ? (
          <div className="kb-rel-empty-wrap">
            <UIEmptyState
              title={t('reliability.slo.emptyTitle', undefined, 'No Release SLO snapshot imported yet')}
              description={t(
                'reliability.slo.emptyDesc',
                undefined,
                'Run `kb qa ci evidence update --slo-snapshot ci-slo-snapshot.json` to populate release SLO targets.',
              )}
            />
          </div>
        ) : !releaseSlo ? (
          <div className="kb-rel-empty-wrap">
            <UIEmptyState
              title={t('reliability.slo.emptyTitle', undefined, 'No Release SLO snapshot imported yet')}
              description={t(
                'reliability.slo.emptyDesc',
                undefined,
                'Run `kb qa ci evidence update --slo-snapshot ci-slo-snapshot.json` to populate release SLO targets.',
              )}
            />
          </div>
        ) : (
          <div className="kb-rel-slo-grid">
            {releaseSlo.tiles.map((tile) => (
              <div key={tile.id} className="kb-rel-slo-tile">
                <div className="kb-rel-slo-tile-top">
                  <span
                    className={`kb-rel-kpi-value${tile.tone !== 'muted' ? ` kb-rel-kpi-value--${tile.tone}` : ' kb-rel-kpi-value--muted'}`}
                  >
                    {tile.valueText}
                  </span>
                  <UIStatusMark
                    tone={tile.tone === 'muted' ? 'default' : tile.tone}
                    muted={tile.status === 'NO_DATA'}
                    ariaLabel={sloStatusLabel(tile.status)}
                  />
                </div>
                <span className="kb-rel-kpi-label">
                  {t(`reliability.slo.metric.${tile.id}`, undefined, tile.label)}
                </span>
                <span className="kb-rel-kpi-hint">
                  {t(
                    'reliability.slo.targetHint',
                    { target: tile.targetText },
                    'Target {target}',
                  )}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Per-(operation × track) UITable — click row to filter */}
      <section className="kb-rel-surface">
        <div className="kb-rel-surface-header">
          <h2 className="kb-rel-surface-title">
            {t('reliability.matrix.title', undefined, 'By operation and track')}
          </h2>
          <span className="kb-rel-surface-count">
            {t('reliability.clickToFilter', undefined, 'Click a row to filter')}
          </span>
        </div>

        {(data?.matrix?.length ?? 0) === 0 ? (
          <div className="kb-rel-empty-wrap">
            <UIEmptyState
              description={t('reliability.matrix.empty', undefined, 'No completed executions in this window.')}
            />
          </div>
        ) : (
          <UITable<ReliabilityMatrixRow>
            rowKey="key"
            size="small"
            columns={matrixColumns}
            dataSource={data?.matrix ?? []}
            pagination={false}
            scroll={{ x: 'max-content' }}
            onRow={(row) => ({
              onClick: () => handleMatrixRowClick(row),
              className: `kb-rel-matrix-row--clickable${
                operation === row.operation && track === row.track ? ' kb-rel-matrix-row--active' : ''
              }`,
            })}
            mobileCardRender={(row) => (
              <div
                className="kb-rel-mobile-card kb-rel-matrix-row--clickable"
                role="button"
                tabIndex={0}
                onClick={() => handleMatrixRowClick(row)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    handleMatrixRowClick(row);
                  }
                }}
              >
                <div className="kb-rel-mobile-card-top">
                  <strong>{operationLabel(row.operation)}</strong>
                  <UITag>{trackLabel(row.track)}</UITag>
                </div>
                <div className="kb-rel-mobile-card-metrics kb-rel-mono">
                  <span>{formatRateWithDenominator(row.firstPassSuccessRate)}</span>
                  <span className="kb-rel-dot-sep">·</span>
                  <span>{formatReleaseDuration(row.medianMs, locale)}</span>
                </div>
                {row.topFailureClass && (
                  <div>
                    <UITag variant={failureClassTagVariant(row.topFailureClass)}>
                      {failureClassLabel(row.topFailureClass)}
                    </UITag>
                  </div>
                )}
              </div>
            )}
          />
        )}
      </section>

      {/* Failure Taxonomy via UIChartCard with non-green semantic colors + click-to-filter */}
      <UIChartCard
        title={t('reliability.taxonomy.title', undefined, 'Failure taxonomy')}
        subtitle={t('reliability.taxonomy.subtitle', undefined, 'Deterministic root-cause classes across failed attempts')}
        empty={taxonomy.length === 0}
        emptyTitle={t('reliability.taxonomy.emptyTitle', undefined, 'No classified failures')}
        emptyDescription={t('reliability.taxonomy.emptyDesc', undefined, 'Failed attempts in this window will be grouped by cause here.')}
        height={180}
      >
        <div className="kb-rel-taxonomy-list">
          {taxonomy.map((item) => {
            const barColor = failureClassBarColor(item.failureClass);
            const pct = Math.max(4, Math.round(item.share * 100));
            const isActive = failureClassFilter === item.failureClass;
            return (
              <div key={item.failureClass} className="kb-rel-taxonomy-row">
                <button
                  type="button"
                  aria-pressed={isActive}
                  className={`kb-rel-taxonomy-btn${isActive ? ' kb-rel-taxonomy-btn--active' : ''}`}
                  onClick={() => handleTaxonomyClick(item.failureClass)}
                >
                  <div className="kb-rel-taxonomy-head">
                    <div className="kb-rel-taxonomy-label-group">
                      <span
                        className="kb-rel-taxonomy-swatch"
                        style={{ backgroundColor: barColor }}
                        aria-hidden="true"
                      />
                      <span className="kb-rel-taxonomy-label">{failureClassLabel(item.failureClass)}</span>
                    </div>
                    <span className="kb-rel-mono">
                      {item.count} ({Math.round(item.share * 100)}%)
                    </span>
                  </div>
                  <div className="kb-rel-taxonomy-track">
                    <div
                      className="kb-rel-taxonomy-bar"
                      style={{ width: `${pct}%`, backgroundColor: barColor }}
                    />
                  </div>
                  {item.topSummary && (
                    <div className="kb-rel-taxonomy-summary">{item.topSummary}</div>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      </UIChartCard>

      {/* Recent executions capped at 6 + removable filter chips + Show all (N) */}
      <section className="kb-rel-surface">
        <div className="kb-rel-surface-header">
          <div className="kb-rel-surface-title-group">
            <h2 className="kb-rel-surface-title">
              {t('reliability.executions.title', undefined, 'Recent executions')}
            </h2>
            <span className="kb-rel-surface-count">
              {t(
                'reliability.executions.count',
                { count: executions.length },
                '{count, plural, =0 {0 executions} one {# execution} other {# executions}}',
              )}
            </span>
          </div>

          {activeFilterCount > 0 && (
            <div className="kb-rel-filter-chips">
              {channel && (
                <UITag closable onClose={() => setChannel(undefined)}>
                  {channelLabel(channel)}
                </UITag>
              )}
              {operation && (
                <UITag closable onClose={() => setOperation(undefined)}>
                  {operationLabel(operation)}
                </UITag>
              )}
              {track && (
                <UITag closable onClose={() => setTrack(undefined)}>
                  {trackLabel(track)}
                </UITag>
              )}
              {failureClassFilter && (
                <UITag
                  variant={failureClassTagVariant(failureClassFilter)}
                  closable
                  onClose={() => setFailureClassFilter(undefined)}
                >
                  {failureClassLabel(failureClassFilter)}
                </UITag>
              )}
            </div>
          )}
        </div>

        {executions.length === 0 ? (
          <div className="kb-rel-empty-wrap">
            <UIEmptyState
              description={t('reliability.executions.empty', undefined, 'No executions recorded in this window.')}
            />
          </div>
        ) : (
          <>
            <div className="kb-rel-timeline-list">
              {visibleExecutions.map((exec) => (
                <div key={exec.executionId} className="kb-rel-row-wrap">
                  <button
                    type="button"
                    className={`kb-rel-row${isMobile ? ' kb-rel-row--compact' : ''}`}
                    onClick={() => setSelectedExecution(exec)}
                  >
                    <div className="kb-rel-row-primary">
                      <UIStatusMark
                        tone={outcomeTone(exec.finalOutcome)}
                        ariaLabel={outcomeLabel(exec.finalOutcome)}
                      />
                      <span className="kb-rel-row-version">
                        {exec.version ? formatVersionDisplay(exec.version) : operationLabel(exec.operation)}
                      </span>
                      <UITag>{trackLabel(exec.track)}</UITag>
                      {exec.channel !== 'unknown' && (
                        <UITag variant={channelSemanticVariant(exec.channel)}>
                          {channelLabel(exec.channel)}
                        </UITag>
                      )}
                      {exec.recoveredOnRetry && (
                        <UITag variant="info">
                          {t('reliability.badge.recovered', undefined, 'Recovered on retry')}
                        </UITag>
                      )}
                      {exec.isRollback && (
                        <UITag variant="warning">
                          {t('reliability.badge.rollback', undefined, 'Rollback')}
                        </UITag>
                      )}
                      {exec.failureClass && !exec.recoveredOnRetry && (
                        <UITag variant={failureClassTagVariant(exec.failureClass)}>
                          {failureClassLabel(exec.failureClass)}
                        </UITag>
                      )}
                    </div>

                    <div className="kb-rel-row-right">
                      <span className="kb-rel-mono">
                        {t('reliability.executions.attempts', { count: exec.attemptCount }, `${exec.attemptCount}x`)}
                      </span>
                      <span className="kb-rel-mono">
                        {formatReleaseDuration(exec.durationMs, locale)}
                      </span>
                      <UITimestamp value={exec.startedAt} mode="relative" />
                      <UIIcon name="chevron-right" />
                    </div>
                  </button>
                </div>
              ))}
            </div>

            {executions.length > DEFAULT_VISIBLE_EXECUTIONS && (
              <div className="kb-rel-surface-footer">
                <UIButton
                  variant="text"
                  size="small"
                  onClick={() => setShowAllExecutions((prev) => !prev)}
                >
                  {showAllExecutions
                    ? t('common.showLess', undefined, 'Show less')
                    : t('common.showAll', { count: executions.length }, `Show all (${executions.length})`)}
                </UIButton>
              </div>
            )}
          </>
        )}
      </section>

      <ReleaseExecutionDrawer
        execution={selectedExecution}
        open={Boolean(selectedExecution)}
        onClose={() => setSelectedExecution(null)}
      />
    </div>
  );
}
