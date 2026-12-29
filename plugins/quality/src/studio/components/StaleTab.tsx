/**
 * Stale Packages tab - shows packages that need rebuilding
 */

import * as React from 'react';
import { useData, UICard, UITable, UITag, type UITagVariant, UISkeletonTable, UIAlert, UISpace, UIButton, UITypographyText, UIIcon, usePluginI18n } from '@kb-labs/sdk/studio';
import type { UITableColumn } from '@kb-labs/sdk/studio';
import type { StaleResponse, StalePackage, StaleChain } from '../../contracts/index.js';
import styles from './StaleTab.module.css';

const Text = UITypographyText;

export function StaleTab() {
  const { t } = usePluginI18n('@kb-labs/quality');
  const { data, isLoading, isError } = useData<StaleResponse>(
    '/v1/plugins/quality/stale?detailed=true',
  );

  if (isLoading) {
    return <UISkeletonTable columns={['2fr', '120px', '120px', '100px']} rows={6} className={styles.loadingSkeleton} />;
  }

  if (isError) {
    return <UIAlert message={t('stale.loadError', undefined, 'Failed to load stale packages')} variant="error" showIcon />;
  }

  const getSeverityColor = (severity: string): UITagVariant => {
    switch (severity) {
      case 'critical': return 'error';
      case 'high': return 'warning';
      case 'medium': return 'warning';
      case 'low': return 'info';
      default: return 'neutral';
    }
  };

  const getSeverityText = (severity: string): string => {
    switch (severity) {
      case 'critical': return t('stale.severity.critical', undefined, 'Critical');
      case 'high': return t('stale.severity.high', undefined, 'High');
      case 'medium': return t('stale.severity.medium', undefined, 'Medium');
      case 'low': return t('stale.severity.low', undefined, 'Low');
      default: return severity;
    }
  };

  const getReasonText = (reason: string): string => {
    switch (reason) {
      case 'source-newer': return t('stale.reason.sourceNewer', undefined, 'Source Modified');
      case 'dependency-rebuilt': return t('stale.reason.dependencyRebuilt', undefined, 'Dependency Rebuilt');
      case 'missing-dist': return t('stale.reason.missingDist', undefined, 'Missing Build');
      default: return reason;
    }
  };

  const getReasonColor = (reason: string): UITagVariant => {
    switch (reason) {
      case 'source-newer': return 'warning';
      case 'dependency-rebuilt': return 'info';
      case 'missing-dist': return 'error';
      default: return 'neutral';
    }
  };

  const staleColumns: UITableColumn<StalePackage>[] = [
    {
      title: t('table.package', undefined, 'Package'),
      dataIndex: 'name',
      key: 'name',
      sorter: (a, b) => a.name.localeCompare(b.name),
      render: (name: string) => <code>{name}</code>,
    },
    {
      title: t('stale.col.reason', undefined, 'Reason'),
      dataIndex: 'reason',
      key: 'reason',
      filters: [
        { text: t('stale.reason.sourceNewer', undefined, 'Source Modified'), value: 'source-newer' },
        { text: t('stale.reason.dependencyRebuilt', undefined, 'Dependency Rebuilt'), value: 'dependency-rebuilt' },
        { text: t('stale.reason.missingDist', undefined, 'Missing Build'), value: 'missing-dist' },
      ],
      onFilter: (value, record) => record.reason === value,
      render: (reason: string) => (
        <UITag variant={getReasonColor(reason)}>{getReasonText(reason)}</UITag>
      ),
    },
    {
      title: t('stale.col.severity', undefined, 'Severity'),
      dataIndex: 'severity',
      key: 'severity',
      sorter: (a, b) => {
        const order = ['critical', 'high', 'medium', 'low'];
        return order.indexOf(a.severity) - order.indexOf(b.severity);
      },
      filters: [
        { text: t('stale.severity.critical', undefined, 'Critical'), value: 'critical' },
        { text: t('stale.severity.high', undefined, 'High'), value: 'high' },
        { text: t('stale.severity.medium', undefined, 'Medium'), value: 'medium' },
        { text: t('stale.severity.low', undefined, 'Low'), value: 'low' },
      ],
      onFilter: (value, record) => record.severity === value,
      render: (severity: string) => (
        <UITag variant={getSeverityColor(severity)}>{getSeverityText(severity).toUpperCase()}</UITag>
      ),
    },
    {
      title: t('stale.col.affected', undefined, 'Affected'),
      dataIndex: 'affectedCount',
      key: 'affectedCount',
      sorter: (a, b) => a.affectedCount - b.affectedCount,
      render: (count: number) => (
        <Text type={count > 10 ? 'danger' : count > 5 ? 'warning' : 'secondary'}>
          {t('stale.packageCount', { count }, `${count} package${count !== 1 ? 's' : ''}`)}
        </Text>
      ),
    },
    {
      title: t('stale.col.modified', undefined, 'Modified'),
      key: 'modified',
      render: (_, record) => {
        if (record.sourceModified) {
          const sourceDate = new Date(record.sourceModified).toLocaleString();
          return (
            <UISpace direction="vertical" size={0}>
              <Text type="secondary" className={styles.metaText}>
                {t('stale.sourceLabel', { date: sourceDate }, `Source: ${sourceDate}`)}
              </Text>
              {record.distModified && (
                <Text type="secondary" className={styles.metaText}>
                  {(() => {
                    const distDate = new Date(record.distModified).toLocaleString();
                    return t('stale.distLabel', { date: distDate }, `Dist: ${distDate}`);
                  })()}
                </Text>
              )}
            </UISpace>
          );
        }
        return <Text type="secondary">-</Text>;
      },
    },
  ];

  const chainColumns: UITableColumn<StaleChain>[] = [
    {
      title: t('stale.col.rootPackage', undefined, 'Root Package'),
      dataIndex: 'root',
      key: 'root',
      render: (root: string) => <code>{root}</code>,
    },
    {
      title: t('stale.col.depth', undefined, 'Depth'),
      dataIndex: 'depth',
      key: 'depth',
      sorter: (a, b) => a.depth - b.depth,
      render: (depth: number) => (
        <UITag variant={depth > 5 ? 'error' : depth > 3 ? 'warning' : 'info'}>
          {t('stale.depthLevels', { count: depth }, `${depth} levels`)}
        </UITag>
      ),
    },
    {
      title: t('stale.col.affectedPackages', undefined, 'Affected Packages'),
      dataIndex: 'affected',
      key: 'affected',
      sorter: (a, b) => a.affected.length - b.affected.length,
      render: (affected: string[]) => (
        <Text type={affected.length > 20 ? 'danger' : 'secondary'}>
          {t('stale.packageCount', { count: affected.length }, `${affected.length} package${affected.length !== 1 ? 's' : ''}`)}
        </Text>
      ),
    },
  ];

  return (
    <div>
      {/* Summary Alert */}
      {data && data.totalStale > 0 ? (
        <UIAlert
          variant="error"
          showIcon
          icon={<UIIcon name="ClockCircleOutlined" />}
          message={
            <UISpace>
              <strong>
                {t(
                  'stale.detectedSummary',
                  { count: data.totalStale },
                  `${data.totalStale} stale package${data.totalStale > 1 ? 's' : ''} detected`,
                )}
              </strong>
              <Text type="secondary">
                {t(
                  'stale.affectingSummary',
                  { count: data.totalAffected },
                  `affecting ${data.totalAffected} downstream package${data.totalAffected > 1 ? 's' : ''}`,
                )}
              </Text>
            </UISpace>
          }
          action={
            <UISpace>
              <UIButton variant="primary" danger icon={<UIIcon name="ThunderboltOutlined" />} size="small">
                {t('stale.rebuildAll', undefined, 'Rebuild All')}
              </UIButton>
              <UIButton size="small">{t('stale.exportReport', undefined, 'Export Report')}</UIButton>
            </UISpace>
          }
          className={styles.sectionSpacing}
        />
      ) : (
        <UIAlert
          variant="success"
          showIcon
          message={t('stale.allUpToDate', undefined, 'All packages are up to date')}
          description={t(
            'stale.allUpToDateDesc',
            undefined,
            'No stale packages detected. Your monorepo build state is healthy.',
          )}
          className={styles.sectionSpacing}
        />
      )}

      {/* Critical Chains */}
      {data?.criticalChains && data.criticalChains.length > 0 && (
        <UICard
          title={t('stale.criticalChainsTitle', undefined, 'Critical Rebuild Chains')}
          className={styles.sectionSpacing}
        >
          <UIAlert
            variant="warning"
            showIcon
            message={t('stale.highImpactTitle', undefined, 'High-impact stale packages')}
            description={t(
              'stale.highImpactDesc',
              undefined,
              'These packages affect many downstream packages. Rebuilding them will trigger cascading rebuilds.',
            )}
            className={styles.innerAlert}
          />
          <UITable
            dataSource={data.criticalChains}
            columns={chainColumns}
            rowKey="root"
            pagination={{ pageSize: 5 }}
          />
        </UICard>
      )}

      {/* Stale Packages Table */}
      <UICard title={t('stale.packagesTitle', undefined, 'Stale Packages')}>
        <UITable
          dataSource={data?.stalePackages ?? []}
          columns={staleColumns}
          rowKey="name"
          pagination={{ pageSize: 20 }}
          expandable={{
            expandedRowRender: (record) => (
              <div className={styles.expandedRow}>
                <UISpace direction="vertical" size={8} className={styles.expandedSpace}>
                  <div>
                    <Text strong>{t('stale.pathLabel', undefined, 'Path:')} </Text>
                    <Text type="secondary" code>
                      {record.path}
                    </Text>
                  </div>
                  {record.affectedPackages && record.affectedPackages.length > 0 && (
                    <div>
                      <Text strong>
                        {t(
                          'stale.affectedPackagesCount',
                          { count: record.affectedPackages.length },
                          `Affected Packages (${record.affectedPackages.length}):`,
                        )}
                      </Text>
                      <div className={styles.affectedTags}>
                        {record.affectedPackages.slice(0, 10).map((pkg: string) => (
                          <UITag key={pkg} className={styles.affectedTag}>
                            {pkg}
                          </UITag>
                        ))}
                        {record.affectedPackages.length > 10 && (
                          <UITag>
                            {t(
                              'stale.moreCount',
                              { count: record.affectedPackages.length - 10 },
                              `+${record.affectedPackages.length - 10} more`,
                            )}
                          </UITag>
                        )}
                      </div>
                    </div>
                  )}
                </UISpace>
              </div>
            ),
          }}
        />
      </UICard>
    </div>
  );
}
