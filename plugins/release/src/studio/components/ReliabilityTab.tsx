/**
 * Reliability tab — honest, calm release reliability analytics:
 *   - UIFilterBar (window 7d/30d/90d, channel/operation/track filters, quiet Sync action)
 *   - Honest storage/sample-size/stale notices (no fabricated zeros, no composite score)
 *   - 4-item UIMetricStrip with explicit denominators (n) and prior-window delta hints
 *   - Per-(operation × track) UITable with mobileCardRender
 *   - Failure Taxonomy distribution via UIChartCard + useChartColors()
 *   - Recent executions capped at 6 + "Show all (N)" opening ReleaseExecutionDrawer
 */

import * as React from 'react';
import {
  MEDIA_QUERIES,
  UIAlert,
  UIButton,
  UIChartCard,
  UIEmptyState,
  UIErrorState,
  UIFilterBar,
  UIIcon,
  UIMetricStrip,
  UISegmented,
  UISelect,
  UISkeleton,
  UIStatusMark,
  UITable,
  UITag,
  UITimestamp,
  formatErrorMessage,
  useAsyncAction,
  useChartColors,
  useData,
  useMediaQuery,
  useMutateData,
  usePluginI18n,
  type UIMetricStripItem,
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
  failureClassTagVariant,
  formatDeltaBadge,
  formatRatePercent,
  formatRateWithDenominator,
  outcomeTone,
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

export function ReliabilityTab() {
  const { t, locale } = usePluginI18n('@kb-labs/release');
  const isMobile = useMediaQuery(MEDIA_QUERIES.mobile, false);
  const palette = useChartColors();

  const [windowRange, setWindowRange] = React.useState<ReliabilityWindow>('30d');
  const [channel, setChannel] = React.useState<ReliabilityChannel | undefined>(undefined);
  const [operation, setOperation] = React.useState<ReleaseOperation | undefined>(undefined);
  const [track, setTrack] = React.useState<ReleaseTrack | undefined>(undefined);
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

  const activeFilterCount = Number(Boolean(channel)) + Number(Boolean(operation)) + Number(Boolean(track));
  const resetFilters = () => {
    setChannel(undefined);
    setOperation(undefined);
    setTrack(undefined);
    setShowAllExecutions(false);
  };

  const metricsItems = React.useMemo<UIMetricStripItem[]>(() => {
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
            : m.firstPassSuccessRate.value >= 0.9
              ? 'success'
              : m.firstPassSuccessRate.value >= 0.7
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
            : m.effectiveSuccessRate.value >= 0.95
              ? 'success'
              : m.effectiveSuccessRate.value >= 0.8
                ? 'warning'
                : 'error',
        hint: [formatRateWithDenominator(m.effectiveSuccessRate), effDelta ? `Δ ${effDelta}` : null]
          .filter(Boolean)
          .join(' · '),
      },
      {
        key: 'retry',
        label: t('reliability.metric.retryRecovery', undefined, 'Retry recovery'),
        value: formatRateWithDenominator(m.retryRecoveryRate),
        tone: m.retryRecoveryRate.value === null ? 'muted' : 'default',
        hint: retryDelta ? `Δ ${retryDelta}` : undefined,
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
      render: (op: ReleaseOperation) => operationLabel(op),
    },
    {
      key: 'track',
      title: t('reliability.col.track', undefined, 'Track'),
      dataIndex: 'track',
      render: (tr: ReleaseTrack) => <UITag>{trackLabel(tr)}</UITag>,
    },
    {
      key: 'sampleSize',
      title: t('reliability.col.runs', undefined, 'Runs'),
      dataIndex: 'sampleSize',
      width: 72,
      render: (n: number) => <span className="kb-rel-mono">{n}</span>,
    },
    {
      key: 'firstPass',
      title: t('reliability.col.firstPass', undefined, 'First-pass'),
      render: (_, row) => (
        <span className="kb-rel-mono">{formatRateWithDenominator(row.firstPassSuccessRate)}</span>
      ),
    },
    {
      key: 'effective',
      title: t('reliability.col.effective', undefined, 'Effective'),
      render: (_, row) => (
        <span className="kb-rel-mono">{formatRateWithDenominator(row.effectiveSuccessRate)}</span>
      ),
    },
    {
      key: 'recovered',
      title: t('reliability.col.recovered', undefined, 'Recovered'),
      dataIndex: 'recoveredCount',
      width: 96,
      render: (n: number) => <span className="kb-rel-mono">{n}</span>,
    },
    {
      key: 'duration',
      title: t('reliability.col.medianP95', undefined, 'Median / p95'),
      render: (_, row) => (
        <span className="kb-rel-mono">
          {formatReleaseDuration(row.medianMs, locale)} / {formatReleaseDuration(row.p95Ms, locale)}
        </span>
      ),
    },
    {
      key: 'topFailure',
      title: t('reliability.col.topFailure', undefined, 'Top failure'),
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
  const executions: ReliabilityExecutionDetail[] = data?.executions ?? [];
  const visibleExecutions = showAllExecutions
    ? executions
    : executions.slice(0, DEFAULT_VISIBLE_EXECUTIONS);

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
            style={{ minWidth: 120 }}
            placeholder={t('reliability.filter.channel', undefined, 'Channel')}
            value={channel}
            onChange={(val) => setChannel((val as ReliabilityChannel) || undefined)}
            options={CHANNELS.map((c) => ({
              label: c === 'stable' ? 'Stable' : c === 'canary' ? 'Canary' : c === 'rc' ? 'RC' : 'Candidate',
              value: c,
            }))}
          />
          <UISelect
            allowClear
            size="small"
            style={{ minWidth: 130 }}
            placeholder={t('reliability.filter.operation', undefined, 'Operation')}
            value={operation}
            onChange={(val) => setOperation((val as ReleaseOperation) || undefined)}
            options={OPERATIONS.map((op) => ({ label: operationLabel(op), value: op }))}
          />
          <UISelect
            allowClear
            size="small"
            style={{ minWidth: 120 }}
            placeholder={t('reliability.filter.track', undefined, 'Track')}
            value={track}
            onChange={(val) => setTrack((val as ReleaseTrack) || undefined)}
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
        <UISkeleton active lines={7} />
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
        <UIAlert variant="error" showIcon message={formatErrorMessage(syncAction.error)} />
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

      {/* 4-item UIMetricStrip */}
      <UIMetricStrip metrics={metricsItems} loading={isLoading} />

      {/* Explicit denominator & rollback summary line */}
      {data?.metrics && (
        <div className="kb-rel-inline-meta kb-rel-approval-desc">
          <span>
            {t(
              'reliability.denominatorsLine',
              {
                n: data.metrics.sampleSize,
                cfr: formatRateWithDenominator(data.metrics.changeFailureRate),
                rollbacks: data.metrics.rollbackCount,
                rollbackRate: formatRateWithDenominator(data.metrics.rollbackSuccessRate),
              },
              `n=${data.metrics.sampleSize} · Change failure ${formatRateWithDenominator(data.metrics.changeFailureRate)} · Rollbacks ${data.metrics.rollbackCount} (${formatRateWithDenominator(data.metrics.rollbackSuccessRate)})`,
            )}
          </span>
          {data.repo && <span className="kb-rel-mono">{data.repo}</span>}
        </div>
      )}

      {/* Per-(operation × track) UITable */}
      <section className="kb-rel-surface">
        <div className="kb-rel-surface-header">
          <h2 className="kb-rel-surface-title">
            {t('reliability.matrix.title', undefined, 'By operation and track')}
          </h2>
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
            mobileCardRender={(row) => (
              <div className="kb-rel-mobile-card">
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

      {/* Failure Taxonomy via UIChartCard + useChartColors() */}
      <UIChartCard
        title={t('reliability.taxonomy.title', undefined, 'Failure taxonomy')}
        subtitle={t('reliability.taxonomy.subtitle', undefined, 'Deterministic root-cause classes across failed attempts')}
        empty={taxonomy.length === 0}
        emptyTitle={t('reliability.taxonomy.emptyTitle', undefined, 'No classified failures')}
        emptyDescription={t('reliability.taxonomy.emptyDesc', undefined, 'Failed attempts in this window will be grouped by cause here.')}
        height={180}
      >
        <div className="kb-rel-taxonomy-list">
          {taxonomy.map((item, idx) => {
            const barColor = palette.getColor(idx);
            const pct = Math.max(4, Math.round(item.share * 100));
            return (
              <div key={item.failureClass} className="kb-rel-taxonomy-row">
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
              </div>
            );
          })}
        </div>
      </UIChartCard>

      {/* Recent executions capped at 6 + Show all (N) */}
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
                          {exec.channel === 'stable'
                            ? 'Stable'
                            : exec.channel === 'canary'
                              ? 'Canary'
                              : exec.channel}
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
