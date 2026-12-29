import React, { useMemo, useState } from 'react';
import {
  UIButton,
  UICol,
  UIConfirmModal,
  UIEmptyState,
  UIErrorState,
  UIIcon,
  UIMetricStrip,
  UIPage,
  UIPageHeader,
  UIRow,
  UISkeletonDashboard,
  UITag,
  formatErrorMessage,
  formatNumber,
  formatPercent,
  useAsyncAction,
  useData,
  useMutateData,
  useNavigation,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import {
  formatDueDelta,
  formatMoney,
  severityColor,
  statusTagColor,
  type FinopsOverviewPayload,
  type RenewalItemView,
} from './types';
import styles from './overview-page.module.css';

function Surface({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className={styles.surface}>
      <div className={styles.surfaceHeader}>
        <h2 className={styles.surfaceTitle}>{title}</h2>
        {action}
      </div>
      <div className={styles.surfaceBody}>{children}</div>
    </section>
  );
}

export default function OverviewPage() {
  const { t } = usePluginI18n('@kb-labs/finops');
  const { data, isLoading, error, refetch } = useData<FinopsOverviewPayload>('/v1/plugins/finops/overview', {
    retry: false,
  });
  const syncMutation = useMutateData<Record<string, never>, unknown>('/v1/plugins/finops/sync', 'POST');
  const paidMutation = useMutateData<{ itemId: string; amount?: number }, unknown>('/v1/plugins/finops/renewals/paid', 'POST');
  const { navigate } = useNavigation();
  const [confirmItem, setConfirmItem] = useState<RenewalItemView | null>(null);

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

  const paidAction = useAsyncAction(
    async (item: RenewalItemView) => {
      await paidMutation.mutateAsync({ itemId: item.id, amount: item.amount });
      setConfirmItem(null);
      await refetch();
    },
    {
      successMessage: t('overview.paidSuccess', undefined, 'Payment recorded'),
      errorMode: 'toast',
    },
  );

  const topJobs = useMemo(() => {
    if (!data) return [];
    return data.ci.repos
      .flatMap((repo) => repo.topJobs.map((job) => ({ ...job, repoLabel: repo.label })))
      .sort((a, b) => b.billableMinutes - a.billableMinutes)
      .slice(0, 5);
  }, [data]);

  if (isLoading) {
    return (
      <UIPage>
        <UIPageHeader title={t('overview.title', undefined, 'FinOps')} />
        <UISkeletonDashboard metrics={4} chart tableRows={5} />
      </UIPage>
    );
  }

  if (error || !data) {
    return (
      <UIPage>
        <UIPageHeader title={t('overview.title', undefined, 'FinOps')} />
        <UIErrorState
          layout="panel"
          title={t('overview.unavailable', undefined, 'FinOps data unavailable')}
          description={formatErrorMessage(error, t('overview.unavailableHint', undefined, 'Configure plugins.finops in kb.config.local.jsonc and run kb finops update.'))}
          showRetry
          retryText={t('common.retry', undefined, 'Retry')}
          onRetry={() => void refetch()}
        />
      </UIPage>
    );
  }

  const upcomingItems = data.renewals.items.filter((item) => item.enabled).slice(0, 5);
  const topAnomalies = data.anomalies.slice(0, 5);

  const metrics = [
    {
      key: 'burn',
      label: t('overview.metrics.monthlyBurn', undefined, 'Monthly burn'),
      value: formatMoney(data.renewals.monthlyBurn, data.baseCurrency),
      tone: (data.budgetPct !== null && data.budgetPct >= 100
        ? 'error'
        : data.budgetPct !== null && data.budgetPct >= 85
          ? 'warning'
          : 'default') as 'error' | 'warning' | 'default',
      hint: data.budgetLimit
        ? t('overview.hint.budgetPct', { pct: formatPercent(data.budgetPct ?? 0, { digits: 0 }), limit: formatMoney(data.budgetLimit, data.baseCurrency) }, '{pct} of {limit}')
        : t('overview.hint.yearly', { amount: formatMoney(data.renewals.yearlyBurn, data.baseCurrency) }, '{amount} / yr'),
    },
    {
      key: 'due14',
      label: t('overview.metrics.dueNext14d', undefined, 'Due next 14d'),
      value: formatMoney(data.renewals.dueNext14d, data.baseCurrency),
      tone: (data.renewals.overdueCount > 0 ? 'error' : data.renewals.dueSoonCount > 0 ? 'warning' : 'default') as 'error' | 'warning' | 'default',
      hint: data.renewals.overdueCount > 0
        ? t('overview.hint.overdueCount', { count: data.renewals.overdueCount }, '{count} overdue')
        : t('overview.hint.dueSoonCount', { count: data.renewals.dueSoonCount }, '{count} due soon'),
    },
    {
      key: 'ciBillable',
      label: t('overview.metrics.ciBillable', undefined, 'CI billable min'),
      value: formatNumber(data.ci.totalBillableMinutes),
      tone: 'default' as const,
      hint: t('overview.hint.runnerHrsPerDay', { hours: data.ci.dailyRunnerHours }, '{hours} runner-hrs/day'),
    },
    {
      key: 'ciWasted',
      label: t('overview.metrics.ciWasted', undefined, 'Wasted CI share'),
      value: formatPercent(data.ci.wastedSharePct, { digits: 1 }),
      tone: (data.ci.wastedSharePct >= 50 ? 'error' : data.ci.wastedSharePct >= 35 ? 'warning' : 'default') as 'error' | 'warning' | 'default',
      hint: t('overview.hint.wastedMin', { count: formatNumber(data.ci.totalWastedBillableMinutes) }, '{count} wasted min'),
    },
  ];

  return (
    <UIPage>
      <UIPageHeader
        title={t('overview.title', undefined, 'FinOps')}
        description={t('overview.subtitle', undefined, 'Infrastructure renewals, monthly burn rate, and GitHub Actions cost hotspots.')}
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

      <div className={styles.pageStack}>
        <UIMetricStrip metrics={metrics} />

        <Surface title={t('overview.attentionTitle', undefined, 'Needs attention')}>
          {topAnomalies.length === 0 ? (
            <div className={styles.emptyText}>
              {t('overview.attentionEmpty', undefined, 'No active cost or renewal anomalies.')}
            </div>
          ) : (
            <div className={styles.list}>
              {topAnomalies.map((anomaly, idx) => (
                <div
                  key={`${anomaly.entityId}-${idx}`}
                  className={styles.anomalyRow}
                  style={{ borderTop: idx === 0 ? 0 : '1px solid var(--border-primary)' }}
                >
                  <span
                    className={styles.anomalyDot}
                    style={{ background: severityColor(anomaly.severity) }}
                  />
                  <div className={styles.rowBody}>
                    <div className={styles.rowTitle}>
                      {anomaly.title}
                    </div>
                    <div className={styles.anomalyEvidence}>
                      {anomaly.evidence}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Surface>

        <UIRow gutter={[16, 16]} align="stretch">
          <UICol xs={24} lg={12}>
            <Surface
              title={t('overview.upcomingTitle', undefined, 'Upcoming renewals')}
              action={
                <UIButton variant="text" size="small" onClick={() => navigate('finops.renewals')}>
                  {t('common.viewAll', undefined, 'View all')}
                </UIButton>
              }
            >
              {upcomingItems.length === 0 ? (
                <UIEmptyState
                  title={t('overview.upcomingEmpty', undefined, 'No upcoming renewals configured.')}
                  description={t('renewals.emptyDescription', undefined, 'Add items under plugins.finops.items in .kb/kb.config.local.jsonc.')}
                />
              ) : (
                <div className={styles.list}>
                  {upcomingItems.map((item, idx) => (
                    <div
                      key={item.id}
                      className={styles.itemRow}
                      style={{ borderTop: idx === 0 ? 0 : '1px solid var(--border-primary)' }}
                    >
                      <div className={styles.rowBody}>
                        <div className={styles.rowTitleEllipsis}>
                          {item.name}
                        </div>
                        <div className={styles.itemSub}>
                          {item.nextDueDate} · {formatDueDelta(item.daysUntilDue, t)}
                        </div>
                      </div>
                      <UITag variant={statusTagColor(item.status)}>
                        {formatMoney(item.amount, item.currency)}
                      </UITag>
                      <UIButton variant="text" size="small" onClick={() => setConfirmItem(item)}>
                        {t('common.markPaid', undefined, 'Mark paid')}
                      </UIButton>
                    </div>
                  ))}
                </div>
              )}
            </Surface>
          </UICol>

          <UICol xs={24} lg={12}>
            <Surface
              title={t('overview.hotspotsTitle', undefined, 'Top CI hotspots')}
              action={
                <UIButton variant="text" size="small" onClick={() => navigate('finops.ci')}>
                  {t('common.viewAll', undefined, 'View all')}
                </UIButton>
              }
            >
              {topJobs.length === 0 ? (
                <UIEmptyState
                  title={t('overview.hotspotsEmpty', undefined, 'No GitHub Actions snapshots collected yet.')}
                  description={t('ci.emptyDescription', undefined, 'Configure plugins.finops.githubActions and click Sync now.')}
                />
              ) : (
                <div className={styles.list}>
                  {topJobs.map((job, idx) => (
                    <div
                      key={`${job.repoLabel}-${job.workflow}-${job.name}`}
                      className={styles.itemRow}
                      style={{ borderTop: idx === 0 ? 0 : '1px solid var(--border-primary)' }}
                    >
                      <div className={styles.rowBody}>
                        <div className={styles.rowTitleEllipsis}>
                          {job.name}
                        </div>
                        <div className={styles.jobSub}>
                          {job.workflow} · {job.os}
                        </div>
                      </div>
                      <span className={styles.jobMinutes}>
                        {t('common.minutesShort', { value: formatNumber(job.billableMinutes) }, '{value}m')}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </Surface>
          </UICol>
        </UIRow>
      </div>

      <UIConfirmModal
        open={confirmItem !== null}
        title={confirmItem ? `${t('common.markPaid', undefined, 'Mark paid')}: ${confirmItem.name}` : ''}
        description={
          confirmItem
            ? t(
                'overview.markPaidDescription',
                {
                  amount: formatMoney(confirmItem.amount, confirmItem.currency),
                  date: confirmItem.nextDueDate,
                  cycle: confirmItem.cycle,
                },
                '{amount} · advances {date} by one {cycle} cycle.',
              )
            : undefined
        }
        confirmLabel={t('common.markPaid', undefined, 'Mark paid')}
        cancelLabel={t('common.cancel', undefined, 'Cancel')}
        loading={paidAction.isPending}
        onCancel={() => setConfirmItem(null)}
        onConfirm={() => {
          if (confirmItem) {
            void paidAction.run(confirmItem);
          }
        }}
      />
    </UIPage>
  );
}
