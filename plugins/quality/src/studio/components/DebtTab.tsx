import * as React from 'react';
import {
  useData,
  UICard,
  UITable,
  UITag,
  type UITagVariant,
  UIAlert,
  UISkeletonTable,
  UISpace,
  UIIcon,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { UITableColumn } from '@kb-labs/sdk/studio';
import type { DeadCodeResponse, HealthV2Response } from '../../contracts/index.js';
import styles from './DebtTab.module.css';

interface UnusedExportRow { key: string; file: string; symbol: string }
interface UnusedDepRow { key: string; package: string; workspace: string }

function gradeColor(g: string): UITagVariant {
  return ({ A: 'success', B: 'info', C: 'warning', D: 'error', F: 'error' } as Record<string, UITagVariant>)[g] ?? 'neutral';
}

export function DebtTab() {
  const { t } = usePluginI18n('@kb-labs/quality');
  const { data: deadData, isLoading: deadLoading } = useData<DeadCodeResponse>('/v1/plugins/quality/dead-code');
  const { data: healthData, isLoading: healthLoading } = useData<HealthV2Response>('/v1/plugins/quality/health');

  const unusedFileColumns = React.useMemo<UITableColumn<{ key: string; file: string }>[]>(() => [
    {
      title: t('table.file', undefined, 'File'),
      dataIndex: 'file',
      key: 'file',
      ellipsis: true,
      render: (f: string) => <code className={styles.codeMd}>{f}</code>,
    },
  ], [t]);

  const unusedExportColumns = React.useMemo<UITableColumn<UnusedExportRow>[]>(() => [
    {
      title: t('table.file', undefined, 'File'),
      dataIndex: 'file',
      key: 'file',
      ellipsis: true,
      render: (f: string) => <code className={styles.codeMd}>{f}</code>,
    },
    {
      title: t('table.symbol', undefined, 'Symbol'),
      dataIndex: 'symbol',
      key: 'symbol',
      width: 200,
      render: (s: string) => <UITag><code>{s}</code></UITag>,
    },
  ], [t]);

  const unusedDepColumns = React.useMemo<UITableColumn<UnusedDepRow>[]>(() => [
    {
      title: t('table.package', undefined, 'Package'),
      dataIndex: 'package',
      key: 'package',
      render: (p: string) => <code className={styles.codeMd}>{p}</code>,
    },
    {
      title: t('table.workspace', undefined, 'Workspace'),
      dataIndex: 'workspace',
      key: 'workspace',
      width: 220,
      render: (w: string) => <UITag>{w}</UITag>,
    },
  ], [t]);

  if (deadLoading || healthLoading) {
    return <UISkeletonTable columns={['2fr', '120px', '120px', '100px']} rows={6} className={styles.loadingSkeleton} />;
  }

  const tsDetails = healthData?.dimensions?.typescript?.details ?? [];
  const tsScore = healthData?.dimensions?.typescript?.score ?? 100;
  const tsGrade = healthData?.dimensions?.typescript?.grade ?? 'A';

  const unusedFileRows = (deadData?.unusedFiles ?? []).map((f) => ({ key: f, file: f }));
  const unusedExportRows: UnusedExportRow[] = (deadData?.unusedExports ?? []).map((e) => ({
    key: `${e.file}:${e.symbol}`, file: e.file, symbol: e.symbol,
  }));
  const unusedDepRows: UnusedDepRow[] = (deadData?.unusedDependencies ?? []).map((d) => ({
    key: `${d.workspace}:${d.package}`, package: d.package, workspace: d.workspace,
  }));
  const unlistedDepRows: UnusedDepRow[] = (deadData?.unlistedDependencies ?? []).map((d) => ({
    key: `${d.workspace}:${d.package}`, package: d.package, workspace: d.workspace,
  }));

  return (
    <div>
      <UICard styles={{ body: { padding: '18px 24px' } }} className={styles.sectionCard}>
        <div className={styles.metricStrip}>
          {[
            { key: 'tsScore', label: t('debt.typescriptScore', undefined, 'TypeScript Score'), value: `${tsScore}/100`, tag: tsGrade },
            {
              key: 'unusedFiles',
              label: t('debt.unusedFiles', undefined, 'Unused Files'),
              value: unusedFileRows.length,
              color: unusedFileRows.length > 0 ? 'var(--error-text)' : 'var(--success-text)',
            },
            {
              key: 'unusedExports',
              label: t('debt.unusedExports', undefined, 'Unused Exports'),
              value: unusedExportRows.length,
              color: unusedExportRows.length > 0 ? 'var(--warning-text)' : 'var(--success-text)',
            },
            {
              key: 'depIssues',
              label: t('debt.depIssues', undefined, 'Dep Issues'),
              value: unusedDepRows.length + unlistedDepRows.length,
              color: (unusedDepRows.length + unlistedDepRows.length) > 0 ? 'var(--warning-text)' : 'var(--success-text)',
            },
          ].map((metric, i) => (
            <div key={metric.key} className={styles.metricItem}>
              {i > 0 && <span className={styles.metricDivider} />}
              <div className={styles.metricBody}>
                {metric.tag && <UITag variant={gradeColor(metric.tag)}>{metric.tag}</UITag>}
                <span className={styles.metricValue} style={{ color: metric.color }}>
                  {metric.value}
                </span>
                <span className={styles.metricLabel}>{metric.label}</span>
              </div>
            </div>
          ))}
        </div>
      </UICard>

      {tsDetails.length > 0 && (
        <UICard title={t('debt.typescriptHealth', undefined, 'TypeScript Health')} className={styles.sectionCard}>
          {tsDetails.map((detail, i) => (
            <UIAlert key={i} variant={tsScore < 60 ? 'error' : tsScore < 80 ? 'warning' : 'info'}
              showIcon message={detail} className={styles.detailAlert} />
          ))}
        </UICard>
      )}

      {unusedFileRows.length > 0 && (
        <UICard title={<UISpace><span>{t('debt.unusedFiles', undefined, 'Unused Files')}</span>
          <UITag variant="error">{unusedFileRows.length}</UITag></UISpace>} className={styles.listCard}>
          <UITable dataSource={unusedFileRows} columns={unusedFileColumns} size="small" pagination={{ pageSize: 20 }} />
        </UICard>
      )}

      {unusedExportRows.length > 0 && (
        <UICard title={<UISpace><span>{t('debt.unusedExports', undefined, 'Unused Exports')}</span>
          <UITag variant="warning">{unusedExportRows.length}</UITag></UISpace>} className={styles.listCard}>
          <UITable<UnusedExportRow> dataSource={unusedExportRows} columns={unusedExportColumns}
            size="small" pagination={{ pageSize: 20 }} />
        </UICard>
      )}

      {unusedDepRows.length > 0 && (
        <UICard title={<UISpace><span>{t('debt.unusedDependencies', undefined, 'Unused Dependencies')}</span>
          <UITag variant="warning">{unusedDepRows.length}</UITag></UISpace>} className={styles.listCard}>
          <UITable<UnusedDepRow> dataSource={unusedDepRows} columns={unusedDepColumns}
            size="small" pagination={{ pageSize: 20 }} />
        </UICard>
      )}

      {unlistedDepRows.length > 0 && (
        <UICard title={<UISpace><span>{t('debt.unlistedDependencies', undefined, 'Unlisted Dependencies')}</span>
          <UITag variant="error">{unlistedDepRows.length}</UITag></UISpace>}>
          <UITable<UnusedDepRow> dataSource={unlistedDepRows} columns={unusedDepColumns}
            size="small" pagination={{ pageSize: 20 }} />
        </UICard>
      )}

      {unusedFileRows.length === 0 && unusedExportRows.length === 0 &&
       unusedDepRows.length === 0 && unlistedDepRows.length === 0 && (
        <UIAlert variant="success" showIcon icon={<UIIcon name="CheckCircleOutlined" />}
          message={t('debt.noDeadCode', undefined, 'No dead code detected — codebase is clean')} />
      )}
    </div>
  );
}
