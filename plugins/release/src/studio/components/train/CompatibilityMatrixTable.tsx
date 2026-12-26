/**
 * Live Compatibility Matrix table with one-click Breaking / Non-Breaking toggles
 * and optional reason / migrationHint editor.
 */

import * as React from 'react';
import {
  UICard,
  UIButton,
  UIField,
  UIInput,
  UISegmented,
  UISpace,
  UISwitch,
  UITable,
  UITag,
  UITypographyText,
  UIStatusBadge,
  UIAlert,
  usePluginI18n,
  type UITableColumn,
} from '@kb-labs/sdk/studio';
import type {
  BreakingChangeEntry,
  CompatibilityMatrix,
  CompatibilityMatrixEntry,
} from '../../../contracts/index.js';

type MatrixFilter = 'all' | 'breaking' | 'attention';

export interface CompatibilityMatrixTableProps {
  matrix: CompatibilityMatrix;
  breakingChanges: readonly BreakingChangeEntry[];
  onToggleBreaking?: (target: string, breaking: boolean, reason?: string, migrationHint?: string) => void;
  readOnly?: boolean;
  title?: string;
  compact?: boolean;
}

const STATUS_BADGE_LABELS: Record<string, string> = {
  compatible: 'Compatible',
  'requires-update': 'Requires update',
  incompatible: 'Incompatible',
};

const STATUS_VARIANT: Record<CompatibilityMatrixEntry['status'], 'success' | 'warning' | 'error'> = {
  compatible: 'success',
  'requires-update': 'warning',
  incompatible: 'error',
};

export function CompatibilityMatrixTable({
  matrix,
  breakingChanges,
  onToggleBreaking,
  readOnly = false,
  title,
  compact = false,
}: CompatibilityMatrixTableProps) {
  const { t } = usePluginI18n('@kb-labs/release');
  const resolvedTitle = title ?? t('train.compat.title', undefined, 'Compatibility matrix');
  const statusLabels = React.useMemo<Record<string, string>>(
    () => ({
      compatible: t('train.compat.statusCompatible', undefined, STATUS_BADGE_LABELS.compatible),
      'requires-update': t('train.compat.statusUpdate', undefined, STATUS_BADGE_LABELS['requires-update']),
      incompatible: t('train.compat.statusIncompatible', undefined, STATUS_BADGE_LABELS.incompatible),
    }),
    [t],
  );
  const [filter, setFilter] = React.useState<MatrixFilter>('all');
  const [editingTarget, setEditingTarget] = React.useState<string | null>(null);
  const [reasonDraft, setReasonDraft] = React.useState('');
  const [hintDraft, setHintDraft] = React.useState('');

  const breakingByTarget = React.useMemo(() => {
    const map = new Map<string, BreakingChangeEntry>();
    for (const entry of breakingChanges) {
      map.set(entry.target, entry);
    }
    return map;
  }, [breakingChanges]);

  const counts = React.useMemo(() => {
    let compatible = 0;
    let requiresUpdate = 0;
    let incompatible = 0;
    let breaking = 0;
    for (const row of matrix.entries) {
      if (row.status === 'compatible') { compatible += 1; }
      else if (row.status === 'requires-update') { requiresUpdate += 1; }
      else if (row.status === 'incompatible') { incompatible += 1; }
      if (row.breaking) { breaking += 1; }
    }
    return { compatible, requiresUpdate, incompatible, breaking };
  }, [matrix.entries]);

  const filteredEntries = React.useMemo(() => {
    if (filter === 'breaking') {
      return matrix.entries.filter((row) => row.breaking);
    }
    if (filter === 'attention') {
      return matrix.entries.filter((row) => row.status !== 'compatible');
    }
    return matrix.entries;
  }, [matrix.entries, filter]);

  const openEditor = (row: CompatibilityMatrixEntry) => {
    const existing = breakingByTarget.get(row.target);
    setEditingTarget(row.target);
    setReasonDraft(existing?.reason ?? '');
    setHintDraft(existing?.migrationHint ?? row.migrationHint ?? '');
  };

  const handleSaveNote = (row: CompatibilityMatrixEntry) => {
    if (!onToggleBreaking) { return; }
    onToggleBreaking(row.target, row.breaking, reasonDraft, hintDraft);
    setEditingTarget(null);
  };

  const isBreakingMigration = matrix.upgradeClass === 'breaking-migration';

  const columns: UITableColumn<CompatibilityMatrixEntry>[] = [
    {
      key: 'target',
      title: t('train.compat.colTarget', undefined, 'Target'),
      dataIndex: 'target',
      width: 240,
      render: (target: string, record) => {
        const meta = breakingByTarget.get(target);
        return (
          <div>
            <UITypographyText strong style={{ fontSize: 13 }}>{target}</UITypographyText>
            {meta?.source === 'explicit' && (
              <div>
                <UITypographyText type="secondary" style={{ fontSize: 11 }}>
                  {t('train.compat.sourceExplicit', undefined, 'Explicit override')}
                </UITypographyText>
              </div>
            )}
            {record.breaking && meta?.source === 'commit' && (
              <div>
                <UITypographyText type="secondary" style={{ fontSize: 11 }}>
                  {t('train.compat.sourceCommit', undefined, 'Detected from commit')}
                </UITypographyText>
              </div>
            )}
          </div>
        );
      },
    },
    {
      key: 'kind',
      title: t('train.compat.colKind', undefined, 'Kind'),
      dataIndex: 'kind',
      width: 100,
      render: (kind: string) => <UITag>{kind}</UITag>,
    },
    {
      key: 'version',
      title: t('train.compat.colVersion', undefined, 'Version'),
      dataIndex: 'version',
      width: 160,
      render: (version: string) => (
        <UITypographyText code style={{ fontSize: 12 }}>{version}</UITypographyText>
      ),
    },
    {
      key: 'platformRange',
      title: t('train.compat.colPlatformRange', undefined, 'Host range'),
      dataIndex: 'platformRange',
      width: 160,
      render: (range: string) => (
        <UITypographyText code style={{ fontSize: 12 }}>{range}</UITypographyText>
      ),
    },
    {
      key: 'sdkRange',
      title: t('train.compat.colSdkRange', undefined, 'SDK range'),
      dataIndex: 'sdkRange',
      width: 120,
      render: (range?: string) => (
        range
          ? <UITypographyText code style={{ fontSize: 12 }}>{range}</UITypographyText>
          : <UITypographyText type="secondary">—</UITypographyText>
      ),
    },
    {
      key: 'status',
      title: t('train.compat.colStatus', undefined, 'Status'),
      dataIndex: 'status',
      width: 150,
      render: (status: CompatibilityMatrixEntry['status']) => (
        <UIStatusBadge
          status={status}
          variant={STATUS_VARIANT[status]}
          labels={statusLabels}
        />
      ),
    },
    ...(!readOnly && onToggleBreaking
      ? [
          {
            key: 'breaking',
            title: t('train.compat.colBreaking', undefined, 'Breaking'),
            dataIndex: 'breaking',
            width: 160,
            render: (breaking: boolean, record: CompatibilityMatrixEntry) => {
              const existing = breakingByTarget.get(record.target);
              return (
                <UISpace size={6}>
                  <UISwitch
                    size="small"
                    checked={breaking}
                    checkedChildren={t('train.compat.toggleBreaking', undefined, 'Breaking')}
                    unCheckedChildren={t('train.compat.toggleDropIn', undefined, 'Drop-in')}
                    aria-label={`Toggle breaking change for ${record.target}`}
                    onChange={(checked) => {
                      onToggleBreaking(
                        record.target,
                        checked,
                        existing?.reason,
                        existing?.migrationHint ?? record.migrationHint,
                      );
                    }}
                  />
                  <UIButton
                    variant="text"
                    size="small"
                    onClick={() => openEditor(record)}
                  >
                    {t('train.compat.noteAction', undefined, 'Note')}
                  </UIButton>
                </UISpace>
              );
            },
          },
        ]
      : []),
    {
      key: 'migrationHint',
      title: t('train.compat.colHint', undefined, 'Migration hint'),
      dataIndex: 'migrationHint',
      render: (hint?: string) => (
        hint
          ? <UITypographyText style={{ fontSize: 12 }}>{hint}</UITypographyText>
          : <UITypographyText type="secondary" style={{ fontSize: 12 }}>—</UITypographyText>
      ),
    },
  ];

  const editingRow = editingTarget
    ? matrix.entries.find((entry) => entry.target === editingTarget) ?? null
    : null;

  return (
    <UICard
      size={compact ? 'small' : undefined}
      title={
        <UISpace wrap size={8}>
          <span>{resolvedTitle}</span>
          <UITag variant={isBreakingMigration ? 'error' : 'success'}>
            {isBreakingMigration ? 'breaking-migration' : 'drop-in'}
          </UITag>
          <UITypographyText type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
            {t(
              'train.compat.summary',
              {
                compatible: counts.compatible,
                update: counts.requiresUpdate,
                incompatible: counts.incompatible,
              },
              `${counts.compatible} compatible · ${counts.requiresUpdate} update · ${counts.incompatible} incompatible`,
            )}
          </UITypographyText>
        </UISpace>
      }
      extra={
        <UISegmented
          size="small"
          value={filter}
          onChange={(val) => setFilter(val as MatrixFilter)}
          options={[
            { label: t('train.compat.filterAll', { count: matrix.entries.length }, `All (${matrix.entries.length})`), value: 'all' },
            { label: t('train.compat.filterBreaking', { count: counts.breaking }, `Breaking (${counts.breaking})`), value: 'breaking' },
            { label: t('train.compat.filterAttention', { count: counts.requiresUpdate + counts.incompatible }, `Needs action (${counts.requiresUpdate + counts.incompatible})`), value: 'attention' },
          ]}
        />
      }
    >
      {editingRow && onToggleBreaking && (
        <UIAlert
          variant="info"
          showIcon
          style={{ marginBottom: 12 }}
          message={t('train.compat.editNoteTitle', { target: editingRow.target }, `Edit breaking-change note for ${editingRow.target}`)}
          description={
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12, marginTop: 8 }}>
              <UIField
                label={t('train.compat.reasonLabel', undefined, 'Reason')}
                htmlFor={`breaking-reason-${editingRow.target}`}
                hint={t('train.compat.reasonHint', undefined, 'Shown in changelog and audit trail.')}
              >
                <UIInput
                  id={`breaking-reason-${editingRow.target}`}
                  value={reasonDraft}
                  placeholder={t('train.compat.reasonPlaceholder', undefined, 'e.g. Schema v2 removes deprecated field')}
                  onChange={setReasonDraft}
                />
              </UIField>
              <UIField
                label={t('train.compat.hintLabel', undefined, 'Migration hint')}
                htmlFor={`breaking-hint-${editingRow.target}`}
                hint={t('train.compat.hintHint', undefined, 'Actionable upgrade step for operators.')}
              >
                <UIInput
                  id={`breaking-hint-${editingRow.target}`}
                  value={hintDraft}
                  placeholder={t('train.compat.hintPlaceholder', undefined, 'e.g. Run migration command before restarting')}
                  onChange={setHintDraft}
                />
              </UIField>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8 }}>
                <UIButton size="small" variant="primary" onClick={() => handleSaveNote(editingRow)}>
                  {t('train.compat.applyNote', undefined, 'Apply note')}
                </UIButton>
                <UIButton size="small" onClick={() => setEditingTarget(null)}>
                  {t('common.cancel', undefined, 'Cancel')}
                </UIButton>
              </div>
            </div>
          }
        />
      )}

      <UITable<CompatibilityMatrixEntry>
        ariaLabel={resolvedTitle}
        columns={columns}
        dataSource={filteredEntries}
        rowKey={(row) => `${row.kind}:${row.target}`}
        size="small"
        pagination={filteredEntries.length > 15 ? { pageSize: 15 } : false}
        scroll={{ x: 'max-content' }}
        mobileCardRender={(record) => {
          const existing = breakingByTarget.get(record.target);
          return (
            <div
              style={{
                padding: '12px 14px',
                borderBottom: '1px solid var(--border-hairline, var(--border-primary))',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <UITypographyText strong>{record.target}</UITypographyText>
                <UIStatusBadge
                  status={record.status}
                  variant={STATUS_VARIANT[record.status]}
                  labels={statusLabels}
                />
              </div>
              <UISpace wrap size={6}>
                <UITag>{record.kind}</UITag>
                <UITypographyText code style={{ fontSize: 12 }}>{record.version}</UITypographyText>
                <UITypographyText type="secondary" style={{ fontSize: 12 }}>
                  {record.platformRange}
                </UITypographyText>
              </UISpace>
              {record.migrationHint && (
                <UITypographyText type="secondary" style={{ fontSize: 12 }}>
                  {record.migrationHint}
                </UITypographyText>
              )}
              {!readOnly && onToggleBreaking && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 4 }}>
                  <UISwitch
                    size="small"
                    checked={record.breaking}
                    checkedChildren={t('train.compat.toggleBreaking', undefined, 'Breaking')}
                    unCheckedChildren={t('train.compat.toggleDropIn', undefined, 'Drop-in')}
                    aria-label={`Toggle breaking change for ${record.target}`}
                    onChange={(checked) => {
                      onToggleBreaking(
                        record.target,
                        checked,
                        existing?.reason,
                        existing?.migrationHint ?? record.migrationHint,
                      );
                    }}
                  />
                  <UIButton variant="text" size="small" onClick={() => openEditor(record)}>
                    {t('train.compat.editNoteAction', undefined, 'Edit note')}
                  </UIButton>
                </div>
              )}
            </div>
          );
        }}
      />
    </UICard>
  );
}
