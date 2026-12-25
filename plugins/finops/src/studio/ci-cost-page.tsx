import React, { useMemo } from 'react';
import {
  UIBarChart,
  UIButton,
  UIChartCard,
  UIEmptyState,
  UIErrorState,
  UIIcon,
  UIPage,
  UIPageHeader,
  UISkeleton,
  UITable,
  UITag,
  formatBytes,
  formatErrorMessage,
  formatNumber,
  formatPercent,
  useAsyncAction,
  useChartColors,
  useData,
  useMutateData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { CiJobSummary, CiWorkflowSummary, FinopsCiReport } from './types';
import './finops-studio.css';

type WorkflowRow = CiWorkflowSummary & { repoLabel: string };
type JobRow = CiJobSummary & { repoLabel: string };

export default function CiCostPage() {
  const { t } = usePluginI18n('@kb-labs/finops');
  const palette = useChartColors();
  const { data, isLoading, error, refetch } = useData<FinopsCiReport>('/v1/plugins/finops/ci', {
    retry: false,
  });
  const syncMutation = useMutateData<Record<string, never>, unknown>('/v1/plugins/finops/sync', 'POST');

  const syncAction = useAsyncAction(
    async () => {
      await syncMutation.mutateAsync({});
      await refetch();
    },
    {
      successMessage: t('overview.syncSuccess', undefined, 'FinOps telemetry synced'),
      errorMode: 'toast',
    },
  );

  const workflows: WorkflowRow[] = useMemo(() => {
    if (!data) return [];
    return data.repos
      .flatMap((repo) => repo.workflows.map((wf) => ({ ...wf, repoLabel: repo.label })))
      .sort((a, b) => b.billableMinutes - a.billableMinutes);
  }, [data]);

  const jobs: JobRow[] = useMemo(() => {
    if (!data) return [];
    return data.repos
      .flatMap((repo) => repo.topJobs.map((job) => ({ ...job, repoLabel: repo.label })))
      .sort((a, b) => b.billableMinutes - a.billableMinutes)
      .slice(0, 15);
  }, [data]);

  const chartData = useMemo(() => {
    const billableLabel = t('ci.series.billable', undefined, 'Billable');
    const wastedLabel = t('ci.series.wasted', undefined, 'Wasted');
    return workflows.slice(0, 8).flatMap((wf) => [
      { workflow: wf.workflow, minutes: wf.billableMinutes, kind: billableLabel },
      { workflow: wf.workflow, minutes: wf.wastedBillableMinutes, kind: wastedLabel },
    ]);
  }, [workflows, t]);

  if (isLoading) {
    return (
      <UIPage>
        <UIPageHeader title={t('ci.title', undefined, 'CI & GitHub Actions')} />
        <UISkeleton active lines={6} />
      </UIPage>
    );
  }

  if (error || !data) {
    return (
      <UIPage>
        <UIPageHeader title={t('ci.title', undefined, 'CI & GitHub Actions')} />
        <UIErrorState
          layout="panel"
          title={t('overview.unavailable', undefined, 'FinOps data unavailable')}
          description={formatErrorMessage(error)}
          showRetry
          retryText={t('common.retry', undefined, 'Retry')}
          onRetry={() => void refetch()}
        />
      </UIPage>
    );
  }

  const metrics = [
    {
      key: 'billable',
      label: t('ci.metrics.billable', undefined, 'Billable min'),
      value: formatNumber(data.totalBillableMinutes),
      tone: 'default' as const,
      hint: t('ci.hint.repos', { count: data.repos.length }, '{count, plural, one {# repo} other {# repos}}'),
    },
    {
      key: 'wasted',
      label: t('ci.metrics.wasted', undefined, 'Wasted share'),
      value: formatPercent(data.wastedSharePct, { digits: 1 }),
      tone: (data.wastedSharePct >= 50 ? 'error' : data.wastedSharePct >= 35 ? 'warning' : 'default') as 'error' | 'warning' | 'default',
      hint: t('ci.hint.minutes', { count: formatNumber(data.totalWastedBillableMinutes) }, '{count} min'),
    },
    {
      key: 'macos',
      label: t('ci.metrics.macos', undefined, 'macOS 10x share'),
      value: formatPercent(data.macosSharePct, { digits: 1 }),
      tone: (data.macosSharePct >= 40 ? 'error' : data.macosSharePct >= 25 ? 'warning' : 'default') as 'error' | 'warning' | 'default',
    },
    {
      key: 'daily',
      label: t('ci.metrics.dailyHours', undefined, 'Daily runner hrs'),
      value: `${data.dailyRunnerHours}`,
      tone: 'default' as const,
    },
    {
      key: 'cache',
      label: t('ci.metrics.cache', undefined, 'Actions cache'),
      value: data.cacheUsageBytes !== null ? formatBytes(data.cacheUsageBytes) : t('common.na', undefined, 'n/a'),
      tone: 'default' as const,
      hint: t('ci.hint.cacheCap', undefined, '10 GB GitHub cap'),
    },
  ];

  return (
    <UIPage>
      <UIPageHeader
        title={t('ci.title', undefined, 'CI & GitHub Actions')}
        description={t('ci.subtitle', undefined, 'Effective billable minutes (1x/2x/10x), failure waste, macOS share, and cache storage.')}
        actions={
          <UIButton
            variant="default"
            loading={syncAction.isPending}
            icon={<UIIcon name="SyncOutlined" />}
            onClick={() => void syncAction.run()}
          >
            {syncAction.isPending ? t('common.syncing', undefined, 'Syncing...') : t('common.syncNow', undefined, 'Sync now')}
          </UIButton>
        }
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
        <div className="kb-finops-kpi-grid" role="list" aria-label={t('ci.title', undefined, 'CI & GitHub Actions')}>
          {metrics.map((metric) => (
            <div key={metric.key} className="kb-finops-kpi-item" role="listitem" title={metric.hint}>
              <span
                className={[
                  'kb-finops-kpi-value',
                  metric.tone === 'error'
                    ? 'kb-finops-kpi-value--error'
                    : metric.tone === 'warning'
                      ? 'kb-finops-kpi-value--warning'
                      : '',
                ].filter(Boolean).join(' ')}
              >
                {metric.value}
              </span>
              <span className="kb-finops-kpi-label">{metric.label}</span>
              {metric.hint && <span className="kb-finops-kpi-hint">{metric.hint}</span>}
            </div>
          ))}
        </div>

        {data.repos.length === 0 ? (
          <UIEmptyState
            title={t('ci.emptyTitle', undefined, 'No CI telemetry yet')}
            description={t('ci.emptyDescription', undefined, 'Configure plugins.finops.githubActions and click Sync now.')}
          />
        ) : (
          <>
            <UIChartCard
              title={t('ci.chartTitle', undefined, 'Workflow billable vs wasted minutes')}
              subtitle={t('ci.chartSubtitle', undefined, 'Top workflows by effective billable minutes')}
              empty={chartData.length === 0}
              height={280}
            >
              <UIBarChart
                data={chartData}
                xField="workflow"
                yField="minutes"
                colorField="kind"
                colors={[palette.getColor(0), palette.getColor(2)]}
                group
              />
            </UIChartCard>

            <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>
                {t('ci.workflowsTitle', undefined, 'Workflows')}
              </h2>
              <UITable<WorkflowRow>
                rowKey={(row) => `${row.repoLabel}:${row.workflow}`}
                dataSource={workflows}
                scroll={{ x: 'max-content' }}
                pagination={false}
                mobileCardRender={(wf) => (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 0' }}>
                    <div style={{ fontWeight: 500, fontSize: 13, color: 'var(--text-primary)' }}>{wf.workflow}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                      {t(
                        'ci.mobile.workflowSummary',
                        { billable: formatNumber(wf.billableMinutes), wasted: formatNumber(wf.wastedBillableMinutes), runs: wf.runs },
                        '{billable}m billable · {wasted}m wasted · {runs, plural, one {# run} other {# runs}}',
                      )}
                    </div>
                  </div>
                )}
                columns={[
                  {
                    title: t('ci.colWorkflow', undefined, 'Workflow'),
                    key: 'workflow',
                    render: (_, wf) => (
                      <div>
                        <div style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{wf.workflow}</div>
                        <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{wf.repoLabel}</div>
                      </div>
                    ),
                  },
                  { title: t('ci.colRuns', undefined, 'Runs'), dataIndex: 'runs', key: 'runs', align: 'right' },
                  {
                    title: t('ci.colBillable', undefined, 'Billable'),
                    key: 'billable',
                    align: 'right',
                    render: (_, wf) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{t('common.minutesShort', { value: formatNumber(wf.billableMinutes) }, '{value}m')}</span>,
                  },
                  {
                    title: t('ci.colWasted', undefined, 'Wasted'),
                    key: 'wasted',
                    align: 'right',
                    render: (_, wf) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{t('common.minutesShort', { value: formatNumber(wf.wastedBillableMinutes) }, '{value}m')}</span>,
                  },
                  {
                    title: t('ci.colMacos', undefined, 'macOS %'),
                    key: 'macos',
                    align: 'right',
                    render: (_, wf) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{formatPercent(wf.macosSharePct, { digits: 0 })}</span>,
                  },
                  {
                    title: t('ci.colFail', undefined, 'Fail'),
                    key: 'fail',
                    align: 'right',
                    render: (_, wf) => (
                      <UITag color={wf.consecutiveScheduledFailures >= 3 ? 'error' : wf.failedRuns > 0 ? 'warning' : 'default'}>
                        {wf.failedRuns}/{wf.runs}
                      </UITag>
                    ),
                  },
                ]}
              />
            </section>

            <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>
                {t('ci.jobsTitle', undefined, 'Top expensive jobs')}
              </h2>
              <UITable<JobRow>
                rowKey={(row) => `${row.repoLabel}:${row.workflow}:${row.name}`}
                dataSource={jobs}
                scroll={{ x: 'max-content' }}
                pagination={false}
                mobileCardRender={(job) => (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 0' }}>
                    <div style={{ fontWeight: 500, fontSize: 13, color: 'var(--text-primary)' }}>{job.name}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                      {t(
                        'ci.mobile.jobSummary',
                        { workflow: job.workflow, os: job.os, billable: formatNumber(job.billableMinutes) },
                        '{workflow} · {os} · {billable}m billable',
                      )}
                    </div>
                  </div>
                )}
                columns={[
                  {
                    title: t('ci.colJob', undefined, 'Job'),
                    key: 'job',
                    render: (_, job) => (
                      <div>
                        <div style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{job.name}</div>
                        <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{job.workflow}</div>
                      </div>
                    ),
                  },
                  { title: t('ci.colOs', undefined, 'OS'), dataIndex: 'os', key: 'os' },
                  { title: t('ci.colRuns', undefined, 'Runs'), dataIndex: 'runs', key: 'runs', align: 'right' },
                  {
                    title: t('ci.colBillable', undefined, 'Billable'),
                    key: 'billable',
                    align: 'right',
                    render: (_, job) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{t('common.minutesShort', { value: formatNumber(job.billableMinutes) }, '{value}m')}</span>,
                  },
                  {
                    title: t('ci.colWasted', undefined, 'Wasted'),
                    key: 'wasted',
                    align: 'right',
                    render: (_, job) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{t('common.minutesShort', { value: formatNumber(job.wastedBillableMinutes) }, '{value}m')}</span>,
                  },
                ]}
              />
            </section>
          </>
        )}
      </div>
    </UIPage>
  );
}
