/**
 * Dependencies tab - shows duplicates, unused, and missing dependencies
 */

import * as React from 'react';
import { useData, UICard, UITable, UITag, UISkeletonTable, UIAlert, usePluginI18n } from '@kb-labs/sdk/studio';
import type { UITableColumn } from '@kb-labs/sdk/studio';
import type {
  DependenciesResponse,
  DuplicateDependency,
  VersionInfo,
  UnusedDependency,
  MissingDependency,
} from '../../contracts/index.js';
import styles from './DependenciesTab.module.css';

export function DependenciesTab() {
  const { t } = usePluginI18n('@kb-labs/quality');
  const { data, isLoading, isError } = useData<DependenciesResponse>(
    '/v1/plugins/quality/dependencies',
  );

  if (isLoading) {
    return <UISkeletonTable columns={['2fr', '120px', '120px', '100px']} rows={6} className={styles.loadingSkeleton} />;
  }

  if (isError) {
    return <UIAlert message={t('dependencies.loadError', undefined, 'Failed to load dependencies')} variant="error" showIcon />;
  }

  const duplicatesColumns: UITableColumn<DuplicateDependency>[] = [
    {
      title: t('dependencies.col.dependency', undefined, 'Dependency'),
      dataIndex: 'name',
      key: 'name',
      sorter: (a, b) => a.name.localeCompare(b.name),
    },
    {
      title: t('dependencies.col.versions', undefined, 'Versions'),
      dataIndex: 'versions',
      key: 'versions',
      render: (versions: VersionInfo[]) => (
        <>
          {versions.map((v) => (
            <UITag key={v.version} variant="warning">
              {v.version} ({v.count})
            </UITag>
          ))}
        </>
      ),
    },
    {
      title: t('dependencies.col.totalPackages', undefined, 'Total Packages'),
      dataIndex: 'totalPackages',
      key: 'totalPackages',
      sorter: (a, b) => a.totalPackages - b.totalPackages,
    },
  ];

  const unusedColumns: UITableColumn<UnusedDependency>[] = [
    {
      title: t('dependencies.col.dependency', undefined, 'Dependency'),
      dataIndex: 'name',
      key: 'name',
      sorter: (a, b) => a.name.localeCompare(b.name),
    },
    {
      title: t('dependencies.col.packages', undefined, 'Packages'),
      dataIndex: 'packages',
      key: 'packages',
      render: (packages: string[]) => packages.join(', '),
    },
  ];

  const missingColumns: UITableColumn<MissingDependency>[] = [
    {
      title: t('dependencies.col.dependency', undefined, 'Dependency'),
      dataIndex: 'name',
      key: 'name',
      sorter: (a, b) => a.name.localeCompare(b.name),
    },
    {
      title: t('dependencies.col.packages', undefined, 'Packages'),
      dataIndex: 'packages',
      key: 'packages',
      render: (packages: string[]) => packages.join(', '),
    },
    {
      title: t('dependencies.col.importedIn', undefined, 'Imported In'),
      dataIndex: 'importedIn',
      key: 'importedIn',
      render: (files: string[]) => files.join(', '),
    },
  ];

  const dupCount = data?.duplicates?.length ?? 0;
  const unusedCount = data?.unused?.length ?? 0;
  const missingCount = data?.missing?.length ?? 0;

  return (
    <div>
      {data && data.totalIssues === 0 && (
        <UIAlert
          message={t('dependencies.noIssuesTitle', undefined, 'No dependency issues found!')}
          description={t(
            'dependencies.noIssuesDesc',
            undefined,
            'Your monorepo has no duplicate, unused, or missing dependencies.',
          )}
          variant="success"
          showIcon
          className={styles.sectionSpacing}
        />
      )}

      {/* Duplicates */}
      <UICard
        title={t('dependencies.duplicatesTitle', { count: dupCount }, `Duplicate Dependencies (${dupCount})`)}
        className={styles.sectionSpacing}
      >
        <UITable
          dataSource={data?.duplicates ?? []}
          columns={duplicatesColumns}
          rowKey="name"
          pagination={{ pageSize: 10 }}
        />
      </UICard>

      {/* Unused */}
      <UICard
        title={t('dependencies.unusedTitle', { count: unusedCount }, `Unused Dependencies (${unusedCount})`)}
        className={styles.sectionSpacing}
      >
        <UITable
          dataSource={data?.unused ?? []}
          columns={unusedColumns}
          rowKey="name"
          pagination={{ pageSize: 10 }}
        />
      </UICard>

      {/* Missing */}
      <UICard title={t('dependencies.missingTitle', { count: missingCount }, `Missing Dependencies (${missingCount})`)}>
        <UITable
          dataSource={data?.missing ?? []}
          columns={missingColumns}
          rowKey="name"
          pagination={{ pageSize: 10 }}
        />
      </UICard>
    </div>
  );
}
