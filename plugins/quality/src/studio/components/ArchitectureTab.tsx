import * as React from 'react';
import {
  useData,
  UICard,
  UITable,
  UITag,
  UIAlert,
  UISkeleton,
  UISpace,
  UIIcon,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { UITableColumn, UITagVariant } from '@kb-labs/sdk/studio';
import type { LayeringResponse, CouplingResponse } from '../../contracts/index.js';
import type { LayeringViolation, PackageCoupling } from '../../contracts/index.js';

function instabilityVariant(instability: number): UITagVariant {
  if (instability >= 0.8) return 'error';
  if (instability >= 0.6) return 'warning';
  if (instability >= 0.4) return 'info';
  return 'success';
}

function instabilityTag(instability: number): React.ReactNode {
  return (
    <UITag variant={instabilityVariant(instability)}>
      {instability.toFixed(2)}
    </UITag>
  );
}

export function ArchitectureTab() {
  const { t } = usePluginI18n('@kb-labs/quality');
  const { data: couplingData, isLoading: couplingLoading } = useData<CouplingResponse>('/v1/plugins/quality/coupling');
  const { data: layersData, isLoading: layersLoading } = useData<LayeringResponse>('/v1/plugins/quality/layers');

  const couplingColumns = React.useMemo<UITableColumn<PackageCoupling>[]>(() => [
    {
      title: t('table.package', undefined, 'Package'),
      dataIndex: 'name',
      key: 'name',
      render: (name: string) => <code style={{ fontSize: 12 }}>{name}</code>,
      ellipsis: true,
    },
    {
      title: t('architecture.col.afferent', undefined, 'Ca (afferent)'),
      dataIndex: 'afferent',
      key: 'afferent',
      width: 110,
      sorter: (a, b) => a.afferent - b.afferent,
    },
    {
      title: t('architecture.col.efferent', undefined, 'Ce (efferent)'),
      dataIndex: 'efferent',
      key: 'efferent',
      width: 110,
      sorter: (a, b) => a.efferent - b.efferent,
    },
    {
      title: t('architecture.col.instability', undefined, 'Instability'),
      dataIndex: 'instability',
      key: 'instability',
      width: 110,
      defaultSortOrder: 'descend',
      sorter: (a, b) => a.instability - b.instability,
      render: (v: number) => instabilityTag(v),
    },
  ], [t]);

  const violationColumns = React.useMemo<UITableColumn<LayeringViolation>[]>(() => [
    {
      title: t('table.file', undefined, 'File'),
      dataIndex: 'file',
      key: 'file',
      ellipsis: true,
      render: (f: string) => <code style={{ fontSize: 11 }}>{f.replace(/^.*\/src\//, 'src/')}</code>,
    },
    {
      title: t('architecture.col.from', undefined, 'From'),
      key: 'from',
      width: 180,
      render: (_, r) => (
        <UISpace size={4}>
          <UITag>{r.fromPackage}</UITag>
          <span style={{ color: 'var(--text-secondary)', fontSize: 11 }}>L{r.fromLayer}</span>
        </UISpace>
      ),
    },
    {
      title: t('architecture.col.to', undefined, 'To'),
      key: 'to',
      width: 180,
      render: (_, r) => (
        <UISpace size={4}>
          <UITag variant="error">{r.toPackage}</UITag>
          <span style={{ color: 'var(--text-secondary)', fontSize: 11 }}>L{r.toLayer}</span>
        </UISpace>
      ),
    },
    {
      title: t('architecture.col.import', undefined, 'Import'),
      dataIndex: 'importSpecifier',
      key: 'importSpecifier',
      ellipsis: true,
      render: (s: string) => <code style={{ fontSize: 11 }}>{s}</code>,
    },
  ], [t]);

  if (couplingLoading || layersLoading) {
    return <UISkeleton active lines={10} style={{ padding: '24px 0' }} />;
  }

  const totalViolations = layersData?.totalViolations ?? 0;
  const hasViolations = totalViolations > 0;

  return (
    <div>
      {/* Summary strip — single row, not three separate cards */}
      <UICard styles={{ body: { padding: '18px 24px' } }} style={{ marginBottom: 24 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 24, flexWrap: 'wrap' }}>
          {[
            {
              key: 'violations',
              label: t('architecture.layeringViolations', undefined, 'Layering Violations'),
              value: totalViolations,
              color: hasViolations ? 'var(--error-text)' : 'var(--success-text)',
            },
            {
              key: 'avgInstability',
              label: t('architecture.avgInstability', undefined, 'Avg Instability'),
              value: (couplingData?.avgInstability ?? 0).toFixed(2),
            },
            {
              key: 'affectedPackages',
              label: t('architecture.affectedPackages', undefined, 'Affected Packages'),
              value: layersData?.affectedPackages?.length ?? 0,
            },
          ].map((metric, i) => (
            <div key={metric.key} style={{ display: 'flex', alignItems: 'center', gap: 24 }}>
              {i > 0 && <span style={{ width: 1, alignSelf: 'stretch', background: 'var(--border-primary)' }} />}
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
                <span style={{
                  fontSize: 20, fontWeight: 700, fontFamily: 'var(--font-heading)',
                  fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.01em',
                  color: metric.color,
                }}>
                  {metric.value}
                </span>
                <span style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>{metric.label}</span>
              </div>
            </div>
          ))}
        </div>
      </UICard>

      {/* Layering violations */}
      {hasViolations && (
        <UIAlert
          variant="error"
          showIcon
          icon={<UIIcon name="WarningOutlined" />}
          message={t(
            'architecture.violationsDetected',
            { count: totalViolations },
            `${totalViolations} layering violation${totalViolations > 1 ? 's' : ''} detected`,
          )}
          description={t(
            'architecture.violationsDescription',
            undefined,
            'Lower-layer packages are importing from higher-layer packages, breaking the dependency rules.',
          )}
          style={{ marginBottom: 16 }}
        />
      )}

      <UICard title={t('architecture.layeringViolations', undefined, 'Layering Violations')} style={{ marginBottom: 24 }}>
        {!hasViolations ? (
          <UIAlert
            variant="success"
            showIcon
            icon={<UIIcon name="CheckCircleOutlined" />}
            message={t('architecture.noViolations', undefined, 'No layering violations — architecture is clean')}
          />
        ) : (
          <UITable<LayeringViolation>
            dataSource={layersData?.violations ?? []}
            columns={violationColumns}
            rowKey={(r) => `${r.file}:${r.importSpecifier}`}
            size="small"
            pagination={{ pageSize: 20 }}
          />
        )}
      </UICard>

      {/* Coupling metrics */}
      <UICard title={t('architecture.couplingTitle', undefined, 'Package Coupling (Ca/Ce/Instability)')}>
        <UITable<PackageCoupling>
          dataSource={couplingData?.packages ?? []}
          columns={couplingColumns}
          rowKey="name"
          size="small"
          pagination={{ pageSize: 30 }}
        />
      </UICard>
    </div>
  );
}
