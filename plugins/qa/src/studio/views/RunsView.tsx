import * as React from 'react';
import {
  UIAlert,
  UICard,
  UICodeBlock,
  UIDrawer,
  UIEmptyState,
  UIErrorState,
  UIFilterBar,
  UIKeyValueList,
  UISegmented,
  UISelect,
  UISkeletonTable,
  UIStatusBadge,
  UIStatusMark,
  UITable,
  UITag,
  UITimestamp,
  formatDuration,
  formatErrorMessage,
  formatPercent,
  formatShortSha,
  useData,
  usePluginI18n,
  type UITableColumn,
} from '@kb-labs/sdk/studio';
import type {
  QARunFailureItem,
  QARunSummaryItem,
  QARunsResponse,
} from '../../contracts/index.js';
import {
  formatRunIdentifier,
  resolveFailureReasonPresentation,
  resolveFlakyCategoryLabel,
} from '../utils/qa-presentation.js';
import type { QAUrlPatch } from '../utils/url-state.js';
import styles from './RunsView.module.css';

export interface RunsViewProps {
  selectedRunId: string;
  refreshNonce: number;
  onNavigateUrl: (patch: QAUrlPatch) => void;
}

type RunsSubView = 'recent' | 'failures' | 'flaky';
type FlakyRow = QARunsResponse['flaky'][number];

export function RunsView({ selectedRunId, refreshNonce, onNavigateUrl }: RunsViewProps) {
  const { t, locale } = usePluginI18n('@kb-labs/qa');
  const [subView, setSubView] = React.useState<RunsSubView>('recent');
  const [profileFilter, setProfileFilter] = React.useState('');
  const [runnerFilter, setRunnerFilter] = React.useState('');
  const [selectedFailure, setSelectedFailure] = React.useState<QARunFailureItem | null>(null);

  const runsQuery = useData<QARunsResponse>('/v1/plugins/qa/runs');

  const refetchRunsRef = React.useRef(runsQuery.refetch);
  refetchRunsRef.current = runsQuery.refetch;

  React.useEffect(() => {
    if (refreshNonce > 0) {
      void refetchRunsRef.current();
    }
  }, [refreshNonce]);

  const data = runsQuery.data;

  const profileOptions = React.useMemo(() => {
    const ids = new Set<string>();
    for (const r of data?.recent ?? []) {
      if (r.profileId) {
        ids.add(r.profileId);
      }
    }
    for (const f of data?.failuresAndSkipped ?? []) {
      if (f.profileId) {
        ids.add(f.profileId);
      }
    }
    return [
      { label: t('runs.filter.allProfiles', undefined, 'All profiles'), value: '' },
      ...Array.from(ids)
        .sort()
        .map((id) => ({ label: id, value: id })),
    ];
  }, [data?.recent, data?.failuresAndSkipped, t]);

  const runnerOptions = React.useMemo(() => {
    const runners = new Set<string>();
    for (const r of data?.recent ?? []) {
      runners.add(r.runner);
    }
    return [
      { label: t('runs.filter.allRunners', undefined, 'All runners'), value: '' },
      ...Array.from(runners)
        .sort()
        .map((runner) => ({ label: runner, value: runner })),
    ];
  }, [data?.recent, t]);

  const filteredRecent = React.useMemo(() => {
    return (data?.recent ?? []).filter((item) => {
      if (profileFilter && item.profileId !== profileFilter) {
        return false;
      }
      if (runnerFilter && item.runner !== runnerFilter) {
        return false;
      }
      return true;
    });
  }, [data?.recent, profileFilter, runnerFilter]);

  const filteredFailures = React.useMemo(() => {
    return (data?.failuresAndSkipped ?? []).filter((item) => {
      if (profileFilter && item.profileId !== profileFilter) {
        return false;
      }
      return true;
    });
  }, [data?.failuresAndSkipped, profileFilter]);

  const flakyItems = data?.flaky ?? [];

  const activeRun = React.useMemo(() => {
    if (!selectedRunId || !data) {
      return null;
    }
    return data.recent.find((r) => r.runId === selectedRunId) ?? null;
  }, [selectedRunId, data]);

  if (runsQuery.isLoading && !data) {
    return <UISkeletonTable rows={6} />;
  }

  if (runsQuery.isError && !data) {
    return (
      <UIErrorState
        layout="panel"
        title={t('runs.error.title', undefined, 'Could not load test runs')}
        description={formatErrorMessage(
          runsQuery.error,
          t('runs.error.description', undefined, 'The QA runs endpoint did not respond.'),
        )}
        showRetry
        retryText={t('common.retry', undefined, 'Retry')}
        onRetry={() => void runsQuery.refetch()}
      />
    );
  }

  if (!data) {
    return null;
  }

  const activeCount =
    subView === 'recent'
      ? filteredRecent.length
      : subView === 'failures'
        ? filteredFailures.length
        : flakyItems.length;

  const activeFilterCount =
    (profileFilter ? 1 : 0) + (subView === 'recent' && runnerFilter ? 1 : 0);

  const resolveRunStatusBadge = (status: QARunSummaryItem['status']) => {
    if (status === 'passed') {
      return {
        variant: 'success' as const,
        label: t('status.passed', undefined, 'Passed'),
      };
    }
    if (status === 'skipped') {
      return {
        variant: 'warning' as const,
        label: t('status.skipped', undefined, 'Skipped'),
      };
    }
    return {
      variant: 'error' as const,
      label: t('status.failed', undefined, 'Failed'),
    };
  };

  const recentColumns: UITableColumn<QARunSummaryItem>[] = [
    {
      key: 'run',
      title: t('runs.col.run', undefined, 'Run'),
      render: (_val, record) => (
        <div className={styles.primaryCell}>
          <span className={styles.monoId} title={record.runId}>
            {formatRunIdentifier(record.runId)}
          </span>
          <div className={styles.subLine}>
            {record.branch && <span>{record.branch}</span>}
            {record.branch && record.commitSha && (
              <span className={styles.dot} aria-hidden="true">·</span>
            )}
            {record.commitSha && (
              <span className={styles.monoId} title={record.commitSha}>
                {formatShortSha(record.commitSha)}
              </span>
            )}
            {!record.branch && !record.commitSha && <span>{record.mode}</span>}
          </div>
        </div>
      ),
    },
    {
      key: 'profile',
      title: t('runs.col.profile', undefined, 'Profile & runner'),
      width: 210,
      render: (_val, record) => (
        <div className={styles.primaryCell}>
          <span className={styles.titleText}>{record.profileId}</span>
          <span className={styles.subLine}>{`${record.runner} · ${record.mode}`}</span>
        </div>
      ),
    },
    {
      key: 'results',
      title: t('runs.col.results', undefined, 'Results'),
      align: 'right',
      width: 210,
      render: (_val, record) => (
        <span className={styles.resultsGroup}>
          <span className={styles.resultVerified}>
            {t('runs.resultVerifiedShort', { count: record.verifiedCount }, '{count} verified')}
          </span>
          {record.failedCount > 0 && (
            <span className={styles.resultFailed}>
              {t('runs.resultFailedShort', { count: record.failedCount }, '{count} failed')}
            </span>
          )}
          {record.skippedCount > 0 && (
            <span className={styles.resultSkipped}>
              {t('runs.resultSkippedShort', { count: record.skippedCount }, '{count} skipped')}
            </span>
          )}
        </span>
      ),
    },
    {
      key: 'duration',
      title: t('runs.col.duration', undefined, 'Duration'),
      align: 'right',
      width: 110,
      render: (_val, record) => (
        <span className={styles.numericCell}>
          {formatDuration(record.durationMs, locale)}
        </span>
      ),
    },
    {
      key: 'finishedAt',
      title: t('runs.col.finished', undefined, 'Finished'),
      width: 140,
      render: (_val, record) => (
        <UITimestamp value={record.finishedAt} mode="relative" />
      ),
    },
    {
      key: 'status',
      title: t('runs.col.status', undefined, 'Status'),
      width: 130,
      render: (_val, record) => {
        const badge = resolveRunStatusBadge(record.status);
        return (
          <UIStatusBadge
            status={record.status}
            variant={badge.variant}
            label={badge.label}
          />
        );
      },
    },
  ];

  const failuresColumns: UITableColumn<QARunFailureItem>[] = [
    {
      key: 'title',
      title: t('runs.failures.col.check', undefined, 'Check / scenario'),
      render: (_val, record) => (
        <div className={styles.primaryCell}>
          <span className={styles.titleText} title={record.title}>
            {record.title}
          </span>
          <div className={styles.subLine}>
            {record.stepId || record.caseId ? (
              <span className={styles.monoId}>{record.stepId ?? record.caseId}</span>
            ) : null}
            {(record.stepId || record.caseId) && record.specPath ? (
              <span className={styles.dot} aria-hidden="true">·</span>
            ) : null}
            {record.specPath && <span>{record.specPath}</span>}
          </div>
        </div>
      ),
    },
    {
      key: 'profile',
      title: t('runs.failures.col.profile', undefined, 'Profile'),
      width: 150,
      render: (_val, record) => <span>{record.profileId}</span>,
    },
    {
      key: 'reason',
      title: t('runs.failures.col.reason', undefined, 'Outcome'),
      width: 150,
      render: (_val, record) => {
        const pres = resolveFailureReasonPresentation(record.reason, t);
        return (
          <UIStatusBadge
            status={record.reason}
            variant={pres.variant}
            label={pres.label}
          />
        );
      },
    },
    {
      key: 'lastSeen',
      title: t('runs.failures.col.lastSeen', undefined, 'Last seen'),
      width: 140,
      render: (_val, record) => (
        <UITimestamp value={record.lastSeenAt} mode="relative" />
      ),
    },
  ];

  const flakyColumns: UITableColumn<FlakyRow>[] = [
    {
      key: 'case',
      title: t('runs.flaky.col.spec', undefined, 'Scenario / spec'),
      render: (_val, record) => (
        <span className={styles.monoId}>{record.case}</span>
      ),
    },
    {
      key: 'category',
      title: t('runs.flaky.col.category', undefined, 'Category'),
      width: 180,
      render: (_val, record) => (
        <UITag variant="warning">{resolveFlakyCategoryLabel(record.category, t)}</UITag>
      ),
    },
    {
      key: 'window',
      title: t('runs.flaky.col.window', undefined, 'Failures in window'),
      align: 'right',
      width: 150,
      render: (_val, record) => (
        <span className={styles.numericCell}>
          {`${record.failuresInWindow} / ${record.windowSize}`}
        </span>
      ),
    },
    {
      key: 'score',
      title: t('runs.flaky.col.score', undefined, 'Instability'),
      align: 'right',
      width: 120,
      render: (_val, record) => (
        <span className={styles.numericCell}>
          {formatPercent(record.flakyScore, { isRatio: record.flakyScore <= 1 })}
        </span>
      ),
    },
    {
      key: 'streak',
      title: t('runs.flaky.col.streak', undefined, 'Streak'),
      width: 140,
      render: (_val, record) => <span>{record.streak}</span>,
    },
    {
      key: 'lastSeen',
      title: t('runs.failures.col.lastSeen', undefined, 'Last seen'),
      width: 140,
      render: (_val, record) => (
        <UITimestamp value={record.lastSeenAt} mode="relative" />
      ),
    },
  ];

  const isCompletelyEmpty =
    data.comparisonState === 'empty' && data.recent.length === 0;

  return (
    <div className={styles.stack}>
      <UIFilterBar
        primary={
          <UISegmented
            size="sm"
            value={subView}
            onChange={(val) => setSubView(val as RunsSubView)}
            options={[
              { label: t('runs.tab.recent', undefined, 'Recent'), value: 'recent' },
              {
                label: t('runs.tab.failures', undefined, 'Failures & skipped'),
                value: 'failures',
              },
              { label: t('runs.tab.flaky', undefined, 'Flaky'), value: 'flaky' },
            ]}
          />
        }
        secondary={
          subView !== 'flaky' && profileOptions.length > 1 ? (
            <div className={styles.secondaryFilters}>
              <UISelect
                className={styles.filterSelect}
                value={profileFilter}
                options={profileOptions}
                onChange={(val) => setProfileFilter(String(val ?? ''))}
                aria-label={t('runs.filter.profileAria', undefined, 'Filter by profile')}
              />
              {subView === 'recent' && runnerOptions.length > 1 && (
                <UISelect
                  className={styles.filterSelect}
                  value={runnerFilter}
                  options={runnerOptions}
                  onChange={(val) => setRunnerFilter(String(val ?? ''))}
                  aria-label={t('runs.filter.runnerAria', undefined, 'Filter by runner')}
                />
              )}
            </div>
          ) : undefined
        }
        activeFilterCount={activeFilterCount}
        showDesktopReset
        onReset={() => {
          setProfileFilter('');
          setRunnerFilter('');
        }}
        meta={
          <span className={styles.metaCount}>
            {t(
              'runs.meta.itemsCount',
              { count: activeCount },
              '{count, plural, =0 {0 records} one {# record} other {# records}}',
            )}
          </span>
        }
      />

      {subView === 'recent' && !isCompletelyEmpty && data.comparisonState === 'insufficientHistory' && (
        <div className={styles.comparisonNote}>
          <UIStatusMark
            tone="default"
            muted
            label={t(
              'runs.comparison.insufficientHistory',
              undefined,
              'Single run recorded — regression comparison activates after a second run.',
            )}
          />
          {data.comparedAt && <UITimestamp value={data.comparedAt} mode="relative" />}
        </div>
      )}

      {subView === 'recent' && data.comparisonState === 'compared' && data.hasRegressions && (
        <UIAlert
          variant="warning"
          showIcon
          title={t('runs.comparison.regressionsTitle', undefined, 'New failures compared to previous run')}
          message={t(
            'runs.comparison.regressionsDescription',
            undefined,
            'Inspect failing or skipped checks below before promoting this revision to release.',
          )}
        />
      )}

      {subView === 'recent' && isCompletelyEmpty ? (
        <UICard>
          <UIEmptyState
            title={t('runs.empty.title', undefined, 'No test runs recorded yet')}
            description={t(
              'runs.empty.description',
              undefined,
              'Execute Journey, Playwright, or verification suites to populate profile evidence and run history.',
            )}
          />
        </UICard>
      ) : (
        <UICard>
          {subView === 'recent' ? (
            filteredRecent.length === 0 ? (
              <UIEmptyState
                compact
                title={t('runs.emptyFiltered.title', undefined, 'No matching runs')}
                description={t(
                  'runs.emptyFiltered.description',
                  undefined,
                  'Clear the profile or runner filter to view recorded test runs.',
                )}
              />
            ) : (
              <UITable<QARunSummaryItem>
                ariaLabel={t('runs.tab.recent', undefined, 'Recent')}
                columns={recentColumns}
                dataSource={filteredRecent}
                rowKey="runId"
                pagination={false}
                scroll={{ x: 'max-content' }}
                onRow={(record) => ({
                  onClick: () => {
                    setSelectedFailure(null);
                    onNavigateUrl({ run: record.runId });
                  },
                })}
                mobileCardRender={(record) => {
                  const badge = resolveRunStatusBadge(record.status);
                  return (
                    <div className={styles.mobileRow}>
                      <div className={styles.mobileHead}>
                        <span className={styles.monoId} title={record.runId}>
                          {formatRunIdentifier(record.runId)}
                        </span>
                        <UIStatusBadge
                          status={record.status}
                          variant={badge.variant}
                          label={badge.label}
                        />
                      </div>
                      <div className={styles.subLine}>
                        <span>{record.profileId}</span>
                        <span className={styles.dot} aria-hidden="true">·</span>
                        <span>{record.runner}</span>
                        <span className={styles.dot} aria-hidden="true">·</span>
                        <UITimestamp value={record.finishedAt} mode="relative" />
                      </div>
                    </div>
                  );
                }}
              />
            )
          ) : subView === 'failures' ? (
            filteredFailures.length === 0 ? (
              <UIEmptyState
                compact
                title={t('runs.failures.emptyTitle', undefined, 'No failed or skipped checks')}
                description={t(
                  'runs.failures.emptyDescription',
                  undefined,
                  'Recorded runs have no failing or skipped checks matching the selected filter.',
                )}
              />
            ) : (
              <UITable<QARunFailureItem>
                ariaLabel={t('runs.tab.failures', undefined, 'Failures & skipped')}
                columns={failuresColumns}
                dataSource={filteredFailures}
                rowKey="id"
                pagination={false}
                scroll={{ x: 'max-content' }}
                onRow={(record) => ({
                  onClick: () => {
                    onNavigateUrl({ run: null });
                    setSelectedFailure(record);
                  },
                })}
                mobileCardRender={(record) => {
                  const pres = resolveFailureReasonPresentation(record.reason, t);
                  return (
                    <div className={styles.mobileRow}>
                      <div className={styles.mobileHead}>
                        <span className={styles.titleText}>{record.title}</span>
                        <UIStatusBadge
                          status={record.reason}
                          variant={pres.variant}
                          label={pres.label}
                        />
                      </div>
                      <div className={styles.subLine}>
                        <span>{record.profileId}</span>
                        {record.specPath && (
                          <>
                            <span className={styles.dot} aria-hidden="true">·</span>
                            <span>{record.specPath}</span>
                          </>
                        )}
                      </div>
                    </div>
                  );
                }}
              />
            )
          ) : flakyItems.length === 0 ? (
            <UIEmptyState
              compact
              title={t('runs.flaky.emptyTitle', undefined, 'No flaky specs detected')}
              description={t(
                'runs.flaky.emptyDescription',
                undefined,
                'No intermittent E2E or Journey failures have been observed across recent snapshots.',
              )}
            />
          ) : (
            <UITable<FlakyRow>
              ariaLabel={t('runs.tab.flaky', undefined, 'Flaky')}
              columns={flakyColumns}
              dataSource={flakyItems}
              rowKey="case"
              pagination={false}
              scroll={{ x: 'max-content' }}
              mobileCardRender={(record) => (
                <div className={styles.mobileRow}>
                  <div className={styles.mobileHead}>
                    <span className={styles.monoId}>{record.case}</span>
                    <UITag variant="warning">
                      {resolveFlakyCategoryLabel(record.category, t)}
                    </UITag>
                  </div>
                  <div className={styles.subLine}>
                    <span>{`${record.failuresInWindow}/${record.windowSize}`}</span>
                    <span className={styles.dot} aria-hidden="true">·</span>
                    <span>
                      {formatPercent(record.flakyScore, { isRatio: record.flakyScore <= 1 })}
                    </span>
                    <span className={styles.dot} aria-hidden="true">·</span>
                    <UITimestamp value={record.lastSeenAt} mode="relative" />
                  </div>
                </div>
              )}
            />
          )}
        </UICard>
      )}

      <UIDrawer
        open={Boolean(activeRun || selectedFailure)}
        onClose={() => {
          setSelectedFailure(null);
          onNavigateUrl({ run: null });
        }}
        title={
          activeRun
            ? `${t('runs.inspector.runTitle', undefined, 'Run')} · ${formatRunIdentifier(activeRun.runId)}`
            : selectedFailure
              ? selectedFailure.title
              : t('runs.inspector.title', undefined, 'Run details')
        }
        placement="right"
        width={560}
        mobileBottomSheet
        snapPoints={[0.65, 0.92]}
      >
        {activeRun ? (
          <div className={styles.drawerStack}>
            <UIKeyValueList
              columns={2}
              items={[
                {
                  key: 'runId',
                  label: t('runs.inspector.runId', undefined, 'Run ID'),
                  value: activeRun.runId,
                  mono: true,
                  copyText: activeRun.runId,
                },
                {
                  key: 'status',
                  label: t('runs.col.status', undefined, 'Status'),
                  value: (() => {
                    const badge = resolveRunStatusBadge(activeRun.status);
                    return (
                      <UIStatusBadge
                        status={activeRun.status}
                        variant={badge.variant}
                        label={badge.label}
                      />
                    );
                  })(),
                },
                {
                  key: 'profile',
                  label: t('runs.failures.col.profile', undefined, 'Profile'),
                  value: activeRun.profileId,
                },
                {
                  key: 'runner',
                  label: t('runs.inspector.runner', undefined, 'Runner'),
                  value: `${activeRun.runner} (${activeRun.mode})`,
                },
                {
                  key: 'commit',
                  label: t('runs.inspector.commit', undefined, 'Commit SHA'),
                  value: formatShortSha(activeRun.commitSha),
                  mono: true,
                  copyText: activeRun.commitSha ?? undefined,
                  hidden: !activeRun.commitSha,
                },
                {
                  key: 'duration',
                  label: t('runs.col.duration', undefined, 'Duration'),
                  value: formatDuration(activeRun.durationMs, locale),
                },
                {
                  key: 'finishedAt',
                  label: t('runs.col.finished', undefined, 'Finished'),
                  value: <UITimestamp value={activeRun.finishedAt} mode="datetime" />,
                },
                {
                  key: 'artifactPath',
                  label: t('runs.inspector.artifactPath', undefined, 'Evidence path'),
                  value: activeRun.artifactPath ?? '',
                  mono: true,
                  copyText: activeRun.artifactPath,
                  span: 2,
                  hidden: !activeRun.artifactPath,
                },
              ]}
            />

            <section className={styles.sectionBlock}>
              <h3 className={styles.sectionTitle}>
                {t(
                  'runs.inspector.failuresHeading',
                  { count: activeRun.failures.length },
                  'Failed & skipped checks ({count})',
                )}
              </h3>
              {activeRun.failures.length === 0 ? (
                <span className={styles.mutedNote}>
                  {t(
                    'runs.inspector.noFailures',
                    undefined,
                    'All recorded obligations in this run passed without failures or skips.',
                  )}
                </span>
              ) : (
                activeRun.failures.map((item) => {
                  const pres = resolveFailureReasonPresentation(item.reason, t);
                  return (
                    <div key={item.id} className={styles.failureItem}>
                      <div className={styles.failureHead}>
                        <span className={styles.titleText}>{item.title}</span>
                        <UIStatusBadge
                          status={item.reason}
                          variant={pres.variant}
                          label={pres.label}
                        />
                      </div>
                      <div className={styles.subLine}>
                        {item.stepId || item.caseId ? (
                          <span className={styles.monoId}>{item.stepId ?? item.caseId}</span>
                        ) : null}
                        {item.specPath && <span>{item.specPath}</span>}
                      </div>
                      {item.excerpt && (
                        <UICodeBlock code={item.excerpt} maxHeight={320} />
                      )}
                    </div>
                  );
                })
              )}
            </section>
          </div>
        ) : selectedFailure ? (
          <div className={styles.drawerStack}>
            <UIKeyValueList
              columns={2}
              items={[
                {
                  key: 'case',
                  label: t('cases.col.case', undefined, 'Case'),
                  value: selectedFailure.stepId ?? selectedFailure.caseId ?? '—',
                  mono: true,
                },
                {
                  key: 'reason',
                  label: t('runs.failures.col.reason', undefined, 'Outcome'),
                  value: (() => {
                    const pres = resolveFailureReasonPresentation(selectedFailure.reason, t);
                    return (
                      <UIStatusBadge
                        status={selectedFailure.reason}
                        variant={pres.variant}
                        label={pres.label}
                      />
                    );
                  })(),
                },
                {
                  key: 'profile',
                  label: t('runs.failures.col.profile', undefined, 'Profile'),
                  value: selectedFailure.profileId,
                },
                {
                  key: 'lastSeen',
                  label: t('runs.failures.col.lastSeen', undefined, 'Last seen'),
                  value: <UITimestamp value={selectedFailure.lastSeenAt} mode="datetime" />,
                },
                {
                  key: 'specPath',
                  label: t('runs.inspector.specPath', undefined, 'Spec path'),
                  value: selectedFailure.specPath,
                  mono: true,
                  copyText: selectedFailure.specPath,
                  span: 2,
                  hidden: !selectedFailure.specPath,
                },
                {
                  key: 'artifactPath',
                  label: t('runs.inspector.artifactPath', undefined, 'Evidence path'),
                  value: selectedFailure.artifactPath ?? '',
                  mono: true,
                  copyText: selectedFailure.artifactPath,
                  span: 2,
                  hidden: !selectedFailure.artifactPath,
                },
              ]}
            />

            <section className={styles.sectionBlock}>
              <h3 className={styles.sectionTitle}>
                {t('runs.inspector.excerptHeading', undefined, 'Failure diagnostic excerpt')}
              </h3>
              {selectedFailure.excerpt ? (
                <UICodeBlock code={selectedFailure.excerpt} maxHeight={320} />
              ) : (
                <span className={styles.mutedNote}>
                  {t(
                    'runs.inspector.noExcerpt',
                    undefined,
                    'No inline diagnostic output was attached to this evidence entry.',
                  )}
                </span>
              )}
            </section>
          </div>
        ) : null}
      </UIDrawer>
    </div>
  );
}
