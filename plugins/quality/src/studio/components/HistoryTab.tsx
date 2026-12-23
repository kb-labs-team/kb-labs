import * as React from 'react';
import {
  useData,
  useMutateData,
  UICard,
  UITable,
  UITag,
  UIAlert,
  UISkeleton,
  UISpace,
  UIIcon,
  UIButton,
  useNotification,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { UITableColumn, UITagVariant } from '@kb-labs/sdk/studio';
import type { HistoryResponse, QualitySnapshot } from '../../contracts/index.js';

function gradeVariant(grade?: string): UITagVariant {
  return ({ A: 'success', B: 'info', C: 'warning', D: 'error', F: 'error' } as Record<string, UITagVariant>)[grade ?? ''] ?? 'default';
}

function deltaCell(value: number, lowerIsBetter = true): React.ReactNode {
  if (value === 0) return <span style={{ color: 'var(--text-secondary)' }}>—</span>;
  const good = lowerIsBetter ? value < 0 : value > 0;
  const color = good ? 'var(--success-text)' : 'var(--error-text)';
  const arrow = value > 0 ? '▲' : '▼';
  return <span style={{ color }}>{arrow} {Math.abs(value)}</span>;
}

export function HistoryTab() {
  const { t } = usePluginI18n('@kb-labs/quality');
  const { data, isLoading, refetch } = useData<HistoryResponse>('/v1/plugins/quality/history');
  const saveSnapshot = useMutateData<Record<string, never>, QualitySnapshot>('/v1/plugins/quality/snapshot');
  const notify = useNotification();

  const columns = React.useMemo<UITableColumn<QualitySnapshot>[]>(() => [
    { title: t('history.col.date', undefined, 'Date'), dataIndex: 'timestamp', key: 'timestamp', width: 170,
      render: (ts: string) => new Date(ts).toLocaleString() },
    { title: t('history.col.score', undefined, 'Score'), dataIndex: 'score', key: 'score', width: 80,
      sorter: (a, b) => a.score - b.score },
    { title: t('history.col.grade', undefined, 'Grade'), dataIndex: 'grade', key: 'grade', width: 70,
      render: (g: string) => <UITag variant={gradeVariant(g)}>{g}</UITag> },
    { title: t('dimensions.architecture', undefined, 'Architecture'), key: 'arch', width: 110,
      render: (_, r) => (
        <UISpace size={4}>
          <UITag variant={gradeVariant(r.dimensions.architecture.grade)} style={{ fontSize: 11 }}>
            {r.dimensions.architecture.grade}
          </UITag>
          <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{r.dimensions.architecture.score}</span>
        </UISpace>
      ) },
    { title: t('dimensions.typescript', undefined, 'TypeScript'), key: 'ts', width: 110,
      render: (_, r) => (
        <UISpace size={4}>
          <UITag variant={gradeVariant(r.dimensions.typescript.grade)} style={{ fontSize: 11 }}>
            {r.dimensions.typescript.grade}
          </UITag>
          <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{r.dimensions.typescript.score}</span>
        </UISpace>
      ) },
    { title: t('dimensions.deadCode', undefined, 'Dead Code'), key: 'dc', width: 110,
      render: (_, r) => (
        <UISpace size={4}>
          <UITag variant={gradeVariant(r.dimensions.deadCode.grade)} style={{ fontSize: 11 }}>
            {r.dimensions.deadCode.grade}
          </UITag>
          <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{r.dimensions.deadCode.score}</span>
        </UISpace>
      ) },
    { title: t('history.col.violations', undefined, 'Violations'), key: 'violations', width: 95,
      render: (_, r) => (
        <span style={{ color: r.counters.layeringViolations > 0 ? 'var(--error-text)' : 'var(--success-text)' }}>
          {r.counters.layeringViolations}
        </span>
      ) },
    { title: t('history.col.any', undefined, 'Any'), key: 'any', width: 70, render: (_, r) => r.counters.anyCount },
    { title: t('history.col.unused', undefined, 'Unused'), key: 'unused', width: 80, render: (_, r) => r.counters.unusedFiles },
    { title: t('history.col.branch', undefined, 'Branch'), key: 'branch', width: 120, ellipsis: true,
      render: (_, r) => <code style={{ fontSize: 11 }}>{r.git.branch || '—'}</code> },
    { title: t('history.col.commit', undefined, 'Commit'), key: 'commit', width: 90,
      render: (_, r) => <code style={{ fontSize: 11 }}>{r.git.commit ? r.git.commit.slice(0, 7) : '—'}</code> },
  ], [t]);

  function handleSnapshot() {
    saveSnapshot.mutate({}, {
      onSuccess: () => {
        notify.success(t('history.snapshotSaved', undefined, 'Snapshot saved'));
        void refetch();
      },
      onError: (err: unknown) => {
        const error = err instanceof Error ? err.message : String(err);
        notify.error(t('history.snapshotFailed', { error }, `Failed: ${error}`));
      },
    });
  }

  if (isLoading) {
    return <UISkeleton active lines={8} style={{ padding: '24px 0' }} />;
  }

  const snapshots = data?.snapshots ?? [];
  const delta = data?.delta;
  const hasAnyDelta = delta && Object.values(delta).some(v => v !== 0);

  return (
    <div>
      {delta && (
        <UICard title={t('overview.changesSinceLastSnapshot', undefined, 'Changes since last snapshot')} style={{ marginBottom: 24 }}>
          {!hasAnyDelta ? (
            <span style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
              {t('history.noChanges', undefined, 'No changes since last snapshot')}
            </span>
          ) : (
            <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap' }}>
              <div><span style={{ color: 'var(--text-secondary)' }}>{t('history.delta.score', undefined, 'Score')} </span>{deltaCell(delta.score, false)}</div>
              <div><span style={{ color: 'var(--text-secondary)' }}>{t('history.delta.violations', undefined, 'Violations')} </span>{deltaCell(delta.layeringViolations)}</div>
              <div><span style={{ color: 'var(--text-secondary)' }}>{t('metrics.anyCount', undefined, 'Any count')} </span>{deltaCell(delta.anyCount)}</div>
              <div><span style={{ color: 'var(--text-secondary)' }}>{t('history.delta.tsIgnore', undefined, 'Ts-ignore')} </span>{deltaCell(delta.tsIgnoreCount)}</div>
              <div><span style={{ color: 'var(--text-secondary)' }}>{t('metrics.unusedFiles', undefined, 'Unused files')} </span>{deltaCell(delta.unusedFiles)}</div>
              <div><span style={{ color: 'var(--text-secondary)' }}>{t('metrics.unusedDeps', undefined, 'Unused deps')} </span>{deltaCell(delta.unusedDeps)}</div>
              <div><span style={{ color: 'var(--text-secondary)' }}>{t('metrics.avgInstability', undefined, 'Avg instability')} </span>{deltaCell(parseFloat(delta.avgInstability.toFixed(2)))}</div>
            </div>
          )}
        </UICard>
      )}

      <UICard
        title={t('history.title', { count: snapshots.length }, `Snapshot History (${snapshots.length})`)}
        extra={
          <UIButton size="small" icon={<UIIcon name="CameraOutlined" />}
            loading={saveSnapshot.isLoading} onClick={handleSnapshot}>
            {t('history.saveSnapshot', undefined, 'Save Snapshot')}
          </UIButton>
        }
      >
        {snapshots.length === 0 ? (
          <UIAlert variant="info" showIcon icon={<UIIcon name="InfoCircleOutlined" />}
            message={t('history.emptyTitle', undefined, 'No snapshots yet')}
            description={t(
              'history.emptyDescription',
              undefined,
              'Run "kb quality snapshot create" or click "Save Snapshot" to start tracking trends.',
            )} />
        ) : (
          <UITable<QualitySnapshot>
            dataSource={snapshots.slice().reverse()}
            columns={columns}
            rowKey="id"
            size="small"
            pagination={{ pageSize: 20 }}
            scroll={{ x: 1200 }}
            mobileCardRender={(r) => (
              <div style={{ padding: '12px 14px', border: '1px solid var(--border-primary)', borderRadius: 12, background: 'var(--bg-secondary)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 12.5, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                    {new Date(r.timestamp).toLocaleString()}
                  </span>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{r.score}</strong>
                    <UITag color={gradeColor(r.grade)} style={{ marginInlineEnd: 0 }}>{r.grade}</UITag>
                  </div>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 10px', fontSize: 12, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                  <span>{t('history.mobile.arch', undefined, 'Arch')}: {r.dimensions.architecture.grade} ({r.dimensions.architecture.score})</span>
                  <span>{t('history.mobile.ts', undefined, 'TS')}: {r.dimensions.typescript.grade} ({r.dimensions.typescript.score})</span>
                  <span>{t('history.mobile.dead', undefined, 'Dead')}: {r.dimensions.deadCode.grade} ({r.dimensions.deadCode.score})</span>
                  <span>{t('history.mobile.deps', undefined, 'Deps')}: {r.dimensions.depHygiene.grade} ({r.dimensions.depHygiene.score})</span>
                  <span>{t('history.mobile.tests', undefined, 'Tests')}: {r.dimensions.testCoverage.grade} ({r.dimensions.testCoverage.score})</span>
                </div>
              </div>
            )}
          />
        )}
      </UICard>
    </div>
  );
}
