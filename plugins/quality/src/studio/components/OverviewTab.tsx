import * as React from 'react';
import {
  useData,
  UIRow,
  UICol,
  UICard,
  UIProgress,
  UITag,
  UIAlert,
  UISkeleton,
  UIIcon,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { UITagVariant } from '@kb-labs/sdk/studio';
import type { StatsResponse, HealthV2Response, HistoryResponse, DimensionScores } from '../../contracts/index.js';

function gradeVariant(grade?: string): UITagVariant {
  switch (grade) {
    case 'A': return 'success';
    case 'B': return 'info';
    case 'C': return 'warning';
    case 'D':
    case 'F': return 'error';
    default: return 'default';
  }
}

function scoreStatus(score?: number): 'success' | 'exception' | 'normal' {
  if (!score) return 'normal';
  if (score >= 80) return 'success';
  if (score < 60) return 'exception';
  return 'normal';
}

function deltaLabel(value: number, invert = false): React.ReactNode {
  if (value === 0) return null;
  const positive = invert ? value < 0 : value > 0;
  const color = positive ? 'var(--success-text)' : 'var(--error-text)';
  const arrow = value > 0 ? '▲' : '▼';
  return <span style={{ color, fontSize: 12, marginLeft: 4 }}>{arrow} {Math.abs(value)}</span>;
}

const DIMENSIONS: Array<{ key: keyof DimensionScores; labelKey: string; fallback: string; icon: string }> = [
  { key: 'architecture', labelKey: 'dimensions.architecture', fallback: 'Architecture', icon: 'ApartmentOutlined' },
  { key: 'typescript', labelKey: 'dimensions.typescript', fallback: 'TypeScript', icon: 'CodeOutlined' },
  { key: 'deadCode', labelKey: 'dimensions.deadCode', fallback: 'Dead Code', icon: 'DeleteOutlined' },
  { key: 'depHygiene', labelKey: 'dimensions.depHygiene', fallback: 'Dep Hygiene', icon: 'NodeIndexOutlined' },
  { key: 'testCoverage', labelKey: 'dimensions.testCoverage', fallback: 'Test Coverage', icon: 'CheckCircleOutlined' },
];

export function OverviewTab() {
  const { t } = usePluginI18n('@kb-labs/quality');
  const { data: statsData, isLoading: statsLoading } = useData<StatsResponse>('/v1/plugins/quality/stats');
  const { data: healthData, isLoading: healthLoading } = useData<HealthV2Response>('/v1/plugins/quality/health');
  const { data: historyData, isLoading: historyLoading } = useData<HistoryResponse>('/v1/plugins/quality/history');

  if (statsLoading || healthLoading || historyLoading) {
    return <UISkeleton active lines={8} style={{ padding: '24px 0' }} />;
  }

  const delta = historyData?.delta;
  const dimensions: DimensionScores | undefined = historyData?.latest?.dimensions ?? healthData?.dimensions;

  return (
    <div>
      {/* Health Score */}
      <UICard title={t('overview.healthScore', undefined, 'Health Score')} style={{ marginBottom: 24 }}>
        <UIRow gutter={[16, 20]} align="middle">
          <UICol xs={24} md={8} style={{ textAlign: 'center' }}>
            <UIProgress
              type="circle"
              percent={healthData?.score ?? 0}
              size={148}
              status={scoreStatus(healthData?.score)}
            />
            <div style={{ marginTop: 12 }}>
              <UITag variant={gradeVariant(healthData?.grade)} style={{ fontSize: 15, padding: '4px 12px' }}>
                {t('overview.grade', { grade: healthData?.grade ?? '—' }, `Grade ${healthData?.grade ?? '—'}`)}
              </UITag>
              {delta && (
                <div style={{ marginTop: 8, color: 'var(--text-secondary)', fontSize: 13 }}>
                  {deltaLabel(delta.score)} {t('overview.vsPreviousSnapshot', undefined, 'vs previous snapshot')}
                </div>
              )}
            </div>
          </UICol>

          <UICol xs={24} md={16}>
            <UIRow gutter={[12, 12]}>
              {DIMENSIONS.map(({ key, labelKey, fallback, icon }) => {
                const dim = dimensions ? dimensions[key] : undefined;
                const label = t(labelKey, undefined, fallback);
                return (
                  <UICol xs={24} sm={12} key={key}>
                    <div
                      style={{
                        borderRadius: 8,
                        padding: '12px 14px',
                        background: 'var(--bg-tertiary)',
                        border: '1px solid var(--border-hairline, var(--border-primary))',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, fontWeight: 500 }}>
                          <UIIcon name={icon} style={{ flexShrink: 0 }} />
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
                        </span>
                        <UITag variant={gradeVariant(dim?.grade)} style={{ marginInlineEnd: 0, flexShrink: 0 }}>{dim?.grade ?? '—'}</UITag>
                      </div>
                      <UIProgress
                        percent={dim?.score ?? 0}
                        size="small"
                        showInfo={false}
                        strokeColor={
                          (dim?.score ?? 0) >= 80 ? 'var(--success)' :
                          (dim?.score ?? 0) >= 60 ? 'var(--warning)' : 'var(--error)'
                        }
                        style={{ marginTop: 8 }}
                      />
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4, fontVariantNumeric: 'tabular-nums' }}>
                        {dim?.score ?? 0}/100
                      </div>
                    </div>
                  </UICol>
                );
              })}
            </UIRow>
          </UICol>
        </UIRow>
      </UICard>

      {/* Delta summary */}
      {delta && (
        <UIAlert
          variant="info"
          showIcon
          icon={<UIIcon name="LineChartOutlined" />}
          message={t('overview.changesSinceLastSnapshot', undefined, 'Changes since last snapshot')}
          description={
            <UIRow gutter={[12, 8]} style={{ marginTop: 8 }}>
              {[
                { key: 'layeringViolations', label: t('metrics.layeringViolations', undefined, 'Layering violations'), value: -delta.layeringViolations, invert: true },
                { key: 'anyCount', label: t('metrics.anyCount', undefined, 'Any count'), value: -delta.anyCount, invert: true },
                { key: 'unusedFiles', label: t('metrics.unusedFiles', undefined, 'Unused files'), value: -delta.unusedFiles, invert: true },
                { key: 'unusedDeps', label: t('metrics.unusedDeps', undefined, 'Unused deps'), value: -delta.unusedDeps, invert: true },
                { key: 'avgInstability', label: t('metrics.avgInstability', undefined, 'Avg instability'), value: -delta.avgInstability, invert: true },
              ].map(({ key, label, value, invert }) => (
                <UICol key={key}>
                  <span style={{ color: 'var(--text-secondary)' }}>{label}: </span>
                  {deltaLabel(value, invert)}
                  {value === 0 && <span style={{ color: 'var(--text-secondary)' }}>—</span>}
                </UICol>
              ))}
            </UIRow>
          }
          style={{ marginBottom: 24 }}
        />
      )}

      {/* Quick Stats — responsive grid without orphaned vertical dividers on wrap */}
      <UICard styles={{ body: { padding: '16px 20px' } }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 16 }}>
          {[
            { key: 'packages', label: t('overview.packages', undefined, 'Packages'), value: statsData?.packages ?? 0 },
            { key: 'loc', label: t('overview.linesOfCode', undefined, 'Lines of Code'), value: statsData?.loc ?? 0 },
            { key: 'size', label: t('overview.totalSize', undefined, 'Total Size'), value: statsData?.size ?? t('common.na', undefined, 'N/A') },
          ].map((metric) => (
            <div key={metric.key} style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{metric.label}</span>
              <span style={{
                fontSize: 20, fontWeight: 700, fontFamily: 'var(--font-heading)',
                fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.01em',
              }}>
                {metric.value}
              </span>
            </div>
          ))}
        </div>
      </UICard>
    </div>
  );
}
