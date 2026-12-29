/**
 * Step 3: Preview package contents before release
 */

import * as React from 'react';
import {
  UICard,
  UISpace,
  UITypographyText,
  UITitle,
  UITag,
  UISkeletonDetail,
  UIEmptyState,
  UITable,
  UIProgress,
  UIButton,
  UIAlert,
  UIIcon,
  formatBytes,
  useAsyncAction,
  useData,
  useMutateData,
  useTheme,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { PreviewResponse, BuildRequest, BuildResponse } from '../../../contracts/index.js';
import styles from './PreviewStep.module.css';

function getFileExtension(path: string): string {
  const parts = path.split('.');
  return parts.length > 1 ? (parts[parts.length - 1] ?? '') : '';
}

function getFileTypeColor(path: string): string {
  const ext = getFileExtension(path);
  switch (ext) {
    case 'js': case 'mjs': case 'cjs': return 'var(--warning-text)';
    case 'ts': case 'tsx': return 'var(--info-text)';
    case 'd.ts': return 'var(--accent-primary)';
    case 'json': return 'var(--success-text)';
    case 'md': return 'var(--text-primary)';
    case 'map': return 'var(--text-tertiary)';
    default: return 'var(--text-secondary)';
  }
}

interface PreviewStepProps {
  selectedScope: string;
  onPreviewReady: (ready: boolean) => void;
}

export function PreviewStep({ selectedScope, onPreviewReady }: PreviewStepProps) {
  const { t } = usePluginI18n('@kb-labs/release');
  const { antdToken: token } = useTheme();
  const previewUrl = selectedScope ? `/v1/plugins/release/preview?scope=${encodeURIComponent(selectedScope)}` : '';
  const { data: previewData, isLoading, error, refetch } = useData<PreviewResponse>(previewUrl, { enabled: Boolean(previewUrl) });
  const { mutateAsync: triggerBuild, isLoading: buildLoading } = useMutateData<BuildRequest, BuildResponse>(
    '/v1/plugins/release/build',
    'POST',
  );

  const needsBuild = previewData?.packages.some((pkg) => pkg.buildStatus !== 'ready') ?? false;
  const allBuilt = previewData?.allBuilt ?? false;

  React.useEffect(() => {
    if (previewData && previewData.packages.length > 0 && allBuilt) {
      onPreviewReady(true);
    } else {
      onPreviewReady(false);
    }
  }, [previewData, allBuilt, onPreviewReady]);

  const buildAction = useAsyncAction(
    async () => {
      const result = await triggerBuild({ scope: selectedScope });
      if (!result.success) {
        throw new Error(t('preview.buildFailedShort', undefined, 'Build failed'));
      }
      return result;
    },
    {
      successMessage: (result) => t(
        'preview.buildSuccess',
        { built: result.builtCount, total: result.totalCount },
        'Build completed: {built}/{total} packages',
      ),
      errorMessage: (err) => t(
        'preview.buildError',
        { error: err instanceof Error ? err.message : t('common.unknownError', undefined, 'Unknown error') },
        'Build failed: {error}',
      ),
      onSuccess: () => { void refetch(); },
    },
  );
  const handleBuild = () => { void buildAction.run(); };

  if (isLoading) {
    return (
      <UICard>
        <UISkeletonDetail variant="document" />
      </UICard>
    );
  }

  if (error) {
    return (
      <UICard>
        <UIEmptyState
          description={t(
            'preview.loadError',
            { error: error instanceof Error ? error.message : t('common.unknownError', undefined, 'Unknown error') },
            'Failed to load package preview: {error}',
          )}
        />
      </UICard>
    );
  }

  if (!previewData || previewData.packages.length === 0) {
    return (
      <UICard>
        <UIEmptyState description={t('preview.empty', undefined, 'No packages found in release plan. Generate a plan first.')} />
      </UICard>
    );
  }

  const totalFiles = previewData.totalFiles;
  const totalSize = previewData.totalSize;

  const fileTypes = new Map<string, { count: number; size: number }>();
  previewData.packages.forEach((pkg) => {
    pkg.files.forEach((file) => {
      const ext = getFileExtension(file.path) || 'other';
      const current = fileTypes.get(ext) || { count: 0, size: 0 };
      fileTypes.set(ext, { count: current.count + 1, size: current.size + file.size });
    });
  });
  const sortedFileTypes = Array.from(fileTypes.entries()).sort((a, b) => b[1].size - a[1].size).slice(0, 6);

  const columns = [
    {
      title: t('preview.col.file', undefined, 'File'),
      dataIndex: 'path',
      key: 'path',
      render: (path: string) => (
        <UISpace size={4}>
          <UIIcon name="FileOutlined" style={{ color: getFileTypeColor(path) }} />
          <UITypographyText code className={styles.codeText}>{path}</UITypographyText>
        </UISpace>
      ),
    },
    {
      title: t('preview.col.size', undefined, 'Size'),
      dataIndex: 'size',
      key: 'size',
      width: 100,
      align: 'right' as const,
      render: (size: number) => (
        <UITypographyText type="secondary" className={styles.sizeText}>{formatBytes(size)}</UITypographyText>
      ),
    },
  ];

  return (
    <div>
      <UICard className={styles.summaryCard}>
        <div className={styles.summaryHeader}>
          <UISpace size="large">
            <div>
              <UITypographyText type="secondary" className={styles.metricLabel}>{t('preview.totalFiles', undefined, 'Total Files')}</UITypographyText>
              <UITitle level={3} className={styles.metricValue}>{totalFiles}</UITitle>
            </div>
            <div>
              <UITypographyText type="secondary" className={styles.metricLabel}>{t('preview.totalSize', undefined, 'Total Size')}</UITypographyText>
              <UITitle level={3} className={styles.metricValue}>{formatBytes(totalSize)}</UITitle>
            </div>
            <div>
              <UITypographyText type="secondary" className={styles.metricLabel}>{t('preview.packages', undefined, 'Packages')}</UITypographyText>
              <UITitle level={3} className={styles.metricValue}>{previewData.packages.length}</UITitle>
            </div>
          </UISpace>
          <UISpace>
            {allBuilt ? (
              <UITypographyText strong style={{ color: token.colorSuccess }}>{t('preview.readyToPublish', undefined, 'Ready to publish')}</UITypographyText>
            ) : (
              <UITypographyText strong style={{ color: token.colorWarning }}>{t('preview.buildRequired', undefined, 'Build required')}</UITypographyText>
            )}
          </UISpace>
        </div>

        <div className={styles.actionsBlock}>
          <UISpace>
            <UIButton
              variant="primary"
              icon={<UIIcon name="BuildOutlined" />}
              onClick={() => void handleBuild()}
              loading={buildLoading}
              size="small"
            >
              {buildLoading
                ? t('preview.building', undefined, 'Building...')
                : needsBuild
                  ? t('preview.build', undefined, 'Build')
                  : t('preview.rebuild', undefined, 'Rebuild')}
            </UIButton>
            <UIButton
              icon={<UIIcon name="ReloadOutlined" />}
              onClick={() => refetch()}
              disabled={buildLoading}
              size="small"
            >
              {t('preview.refresh', undefined, 'Refresh')}
            </UIButton>
          </UISpace>
          {needsBuild && (
            <UIAlert
              variant="warning"
              message={t('preview.buildWarning', undefined, 'Some packages need to be built before publishing')}
              className={styles.buildAlert}
              showIcon
            />
          )}
        </div>

        <div className={styles.fileTypesBlock}>
          <UITypographyText type="secondary" className={styles.fileTypesLabel}>
            {t('preview.fileTypes', undefined, 'File Types')}
          </UITypographyText>
          <UISpace wrap>
            {sortedFileTypes.map(([ext, stats]) => (
              <UITag key={ext} style={{ margin: 0 }}>
                <span style={{ color: getFileTypeColor(`.${ext}`) }}>.{ext}</span>
                {' '}{stats.count} ({formatBytes(stats.size)})
              </UITag>
            ))}
          </UISpace>
        </div>
      </UICard>

      {previewData.packages.map((pkg) => (
        <UICard
          key={pkg.name}
          title={
            <UISpace>
              <UITypographyText strong>{pkg.name}</UITypographyText>
              <UITag variant="info">v{pkg.version}</UITag>
            </UISpace>
          }
          extra={
            <UISpace>
              {pkg.buildStatus === 'ready' ? (
                <UITag variant="success">{t('preview.status.built', undefined, 'Built')}</UITag>
              ) : pkg.buildStatus === 'building' ? (
                <UITag variant="info">{t('preview.status.building', undefined, 'Building...')}</UITag>
              ) : (
                <UITag variant="warning">{t('preview.status.notBuilt', undefined, 'Not built')}</UITag>
              )}
              <UITag>{t('preview.fileCount', { count: pkg.fileCount }, '{count, plural, =0 {0 files} one {# file} other {# files}}')}</UITag>
              <UITag variant="success">{formatBytes(pkg.totalSize)}</UITag>
            </UISpace>
          }
          className={styles.packageCard}
          size="small"
        >
          <div className={styles.progressWrap}>
            <UIProgress
              percent={100}
              success={{ percent: (pkg.files.filter((f) => f.path.endsWith('.js') || f.path.endsWith('.mjs')).reduce((s, f) => s + f.size, 0) / pkg.totalSize) * 100 }}
              strokeColor={token.colorPrimary}
              trailColor={token.colorFillTertiary}
              showInfo={false}
              size="small"
            />
          </div>
          <UITable
            dataSource={pkg.files}
            columns={columns}
            rowKey="path"
            size="small"
            pagination={pkg.files.length > 10 ? { pageSize: 10 } : false}
          />
        </UICard>
      ))}
    </div>
  );
}
