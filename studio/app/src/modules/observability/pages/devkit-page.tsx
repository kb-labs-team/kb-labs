import { useLocale } from '@kb-labs/studio-hooks';
import {
  UITable,
  UICard,
  UITag,
  UIAlert,
  UIProgress,
  UISkeleton,
  UIPage,
  UIPageHeader,
} from '@kb-labs/studio-ui-kit';
import { useDevKitHealth } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import { AnalyticsSummaryStrip } from '../components/analytics-summary-strip';

function getScoreStatus(score: number): 'success' | 'normal' | 'exception' {
  if (score >= 80) {return 'success';}
  if (score >= 60) {return 'normal';}
  return 'exception';
}

function formatIssueLabel(key: string): string {
  return key
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, str => str.toUpperCase())
    .trim();
}

/**
 * DevKit Health Observability Page
 */
export function DevKitPage() {
  const { t } = useLocale();
  const sources = useDataSources();
  const { data, isLoading, error, isError } = useDevKitHealth(sources.observability);

  if (isError) {
    return (
      <UIPage>
        <UIPageHeader
          title={t('observability.devkit.title', undefined, 'DevKit Health')}
          description={t('observability.devkit.description', undefined, 'Monorepo health and quality metrics')}
        />
        <UIAlert
          message={t('observability.devkit.loadErrorTitle', undefined, 'Failed to load DevKit health')}
          description={
            error instanceof Error
              ? error.message
              : t('observability.devkit.loadErrorFallback', undefined, 'Unknown error. Make sure DevKit is installed and executable.')
          }
          variant="error"
          showIcon
        />
      </UIPage>
    );
  }

  if (isLoading || !data) {
    return (
      <UIPage>
        <UIPageHeader
          title={t('observability.devkit.title', undefined, 'DevKit Health')}
          description={t('observability.devkit.description', undefined, 'Monorepo health and quality metrics')}
        />
        <UISkeleton active lines={8} />
      </UIPage>
    );
  }

  const totalIssues = Object.values(data.issues).reduce((sum: number, count) => sum + (count ?? 0), 0);
  const scoreColor = data.healthScore >= 80
    ? 'var(--success-text)'
    : data.healthScore >= 60
      ? 'var(--text-primary)'
      : 'var(--error-text)';

  return (
    <UIPage>
      <UIPageHeader
        title={t('observability.devkit.title', undefined, 'DevKit Health')}
        description={t('observability.devkit.description', undefined, 'Monorepo health and quality metrics')}
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <AnalyticsSummaryStrip
          metrics={[
            { label: t('observability.devkit.healthScore', undefined, 'Health score'), value: `${data.healthScore}/100`, valueColor: scoreColor },
            { label: t('observability.devkit.grade', undefined, 'Grade'), value: data.grade, valueColor: scoreColor },
            { label: t('observability.devkit.packages', undefined, 'Packages'), value: data.packages },
            {
              label: t('observability.devkit.issues', undefined, 'Issues'),
              value: totalIssues,
              valueColor: totalIssues > 100 ? 'var(--error-text)' : totalIssues > 0 ? 'var(--warning-text)' : undefined,
            },
            ...(data.avgTypeCoverage !== undefined
              ? [{ label: t('observability.devkit.typeCoverage', undefined, 'Type coverage'), value: `${Math.round(data.avgTypeCoverage)}%` }]
              : []),
          ]}
        />

        {data.avgTypeCoverage !== undefined && (
          <UICard title={t('observability.devkit.tsTypeCoverage', undefined, 'TypeScript type coverage')}>
            <UIProgress
              percent={Math.round(data.avgTypeCoverage)}
              status={data.avgTypeCoverage >= 90 ? 'success' : data.avgTypeCoverage >= 70 ? 'normal' : 'exception'}
              strokeColor={data.avgTypeCoverage >= 90 ? 'var(--success)' : data.avgTypeCoverage >= 70 ? 'var(--info)' : 'var(--warning)'}
            />
          </UICard>
        )}

        <UICard
          title={t('observability.devkit.issuesBreakdown', undefined, 'Issues breakdown')}
          extra={
            <span style={{ fontSize: 12, color: 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>
              {t('observability.devkit.scoreExtra', { score: data.healthScore }, 'Score {score}/100')}
            </span>
          }
          styles={{ body: { padding: 0 } }}
        >
          <div style={{ padding: '12px 20px 8px' }}>
            <UIProgress
              percent={data.healthScore}
              status={getScoreStatus(data.healthScore)}
              strokeColor={
                data.healthScore >= 80 ? 'var(--success)' :
                data.healthScore >= 60 ? 'var(--info)' :
                'var(--error)'
              }
              showInfo={false}
              size="small"
            />
          </div>
          <UITable
            dataSource={Object.entries(data.issues)
              .map(([key, count]) => ({
                key,
                issue: formatIssueLabel(key),
                count: count ?? 0,
                severity: (count ?? 0) > 100 ? 'high' : (count ?? 0) > 10 ? 'medium' : 'low',
              }))
              .sort((a, b) => b.count - a.count)}
            columns={[
              {
                title: t('observability.devkit.colIssueType', undefined, 'Issue type'),
                dataIndex: 'issue',
                key: 'issue',
                render: (issue: string) => <span style={{ fontWeight: 500 }}>{issue}</span>,
              },
              {
                title: t('observability.devkit.colCount', undefined, 'Count'),
                dataIndex: 'count',
                key: 'count',
                align: 'right' as const,
                render: (count: number) => (
                  <span style={{
                    fontVariantNumeric: 'tabular-nums',
                    color: count > 100 ? 'var(--error-text)' :
                           count > 10 ? 'var(--warning-text)' :
                           'var(--text-secondary)',
                  }}>
                    {count.toLocaleString()}
                  </span>
                ),
              },
              {
                title: t('observability.devkit.colSeverity', undefined, 'Severity'),
                dataIndex: 'severity',
                key: 'severity',
                align: 'right' as const,
                width: 120,
                render: (severity: string) => {
                  const config = {
                    high: { variant: 'error' as const, label: t('observability.devkit.severityHigh', undefined, 'High') },
                    medium: { variant: 'warning' as const, label: t('observability.devkit.severityMedium', undefined, 'Medium') },
                    low: { variant: 'success' as const, label: t('observability.devkit.severityLow', undefined, 'Low') },
                  }[severity] || { variant: 'default' as const, label: t('observability.devkit.severityUnknown', undefined, 'Unknown') };

                  return <UITag variant={config.variant}>{config.label}</UITag>;
                },
              },
            ]}
            pagination={false}
            size="small"
            scroll={{ x: 'max-content' }}
          />
        </UICard>
      </div>
    </UIPage>
  );
}
