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
  title = 'Compatibility matrix',
  compact = false,
}: CompatibilityMatrixTableProps) {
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
      title: 'Target',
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
                  Explicit override
                </UITypographyText>
              </div>
            )}
            {record.breaking && meta?.source === 'commit' && (
              <div>
                <UITypographyText type="secondary" style={{ fontSize: 11 }}>
                  Detected from commit
                </UITypographyText>
              </div>
            )}
          </div>
        );
      },
    },
    {
      key: 'kind',
      title: 'Kind',
      dataIndex: 'kind',
      width: 100,
      render: (kind: string) => <UITag>{kind}</UITag>,
    },
    {
      key: 'version',
      title: 'Version',
      dataIndex: 'version',
      width: 160,
      render: (version: string) => (
        <UITypographyText code style={{ fontSize: 12 }}>{version}</UITypographyText>
      ),
    },
    {
      key: 'platformRange',
      title: 'Platform range',
      dataIndex: 'platformRange',
      width: 160,
      render: (range: string) => (
        <UITypographyText code style={{ fontSize: 12 }}>{range}</UITypographyText>
      ),
    },
    {
      key: 'sdkRange',
      title: 'SDK range',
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
      title: 'Status',
      dataIndex: 'status',
      width: 150,
      render: (status: CompatibilityMatrixEntry['status']) => (
        <UIStatusBadge
          status={status}
          variant={STATUS_VARIANT[status]}
          labels={STATUS_BADGE_LABELS}
        />
      ),
    },
    ...(!readOnly && onToggleBreaking
      ? [
          {
            key: 'breaking',
            title: 'Breaking',
            dataIndex: 'breaking',
            width: 150,
            render: (breaking: boolean, record: CompatibilityMatrixEntry) => {
              const existing = breakingByTarget.get(record.target);
              return (
                <UISpace size={6}>
                  <UISwitch
                    size="small"
                    checked={breaking}
                    checkedChildren="Breaking"
                    unCheckedChildren="Drop-in"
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
                    Note
                  </UIButton>
                </UISpace>
              );
            },
          },
        ]
      : []),
    {
      key: 'migrationHint',
      title: 'Migration hint',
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
          <span>{title}</span>
          <UITag variant={isBreakingMigration ? 'error' : 'success'}>
            {isBreakingMigration ? 'breaking-migration' : 'drop-in'}
          </UITag>
          <UITypographyText type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
            {counts.compatible} compatible · {counts.requiresUpdate} update · {counts.incompatible} incompatible
          </UITypographyText>
        </UISpace>
      }
      extra={
        <UISegmented
          size="small"
          value={filter}
          onChange={(val) => setFilter(val as MatrixFilter)}
          options={[
            { label: `All (${matrix.entries.length})`, value: 'all' },
            { label: `Breaking (${counts.breaking})`, value: 'breaking' },
            { label: `Needs action (${counts.requiresUpdate + counts.incompatible})`, value: 'attention' },
          ]}
        />
      }
    >
      {editingRow && onToggleBreaking && (
        <UIAlert
          variant="info"
          showIcon
          style={{ marginBottom: 12 }}
          message={`Edit breaking-change note for ${editingRow.target}`}
          description={
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12, marginTop: 8 }}>
              <UIField label="Reason" htmlFor={`breaking-reason-${editingRow.target}`} hint="Shown in changelog and plan audit trail.">
                <UIInput
                  id={`breaking-reason-${editingRow.target}`}
                  value={reasonDraft}
                  placeholder="e.g. Manifest v4 removes legacy field"
                  onChange={setReasonDraft}
                />
              </UIField>
              <UIField label="Migration hint" htmlFor={`breaking-hint-${editingRow.target}`} hint="Actionable upgrade step for operators.">
                <UIInput
                  id={`breaking-hint-${editingRow.target}`}
                  value={hintDraft}
                  placeholder="e.g. Run kb config migrate before restarting"
                  onChange={setHintDraft}
                />
              </UIField>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8 }}>
                <UIButton size="small" variant="primary" onClick={() => handleSaveNote(editingRow)}>
                  Apply note
                </UIButton>
                <UIButton size="small" onClick={() => setEditingTarget(null)}>
                  Cancel
                </UIButton>
              </div>
            </div>
          }
        />
      )}

      <UITable<CompatibilityMatrixEntry>
        ariaLabel="Release train compatibility matrix"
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
                  labels={STATUS_BADGE_LABELS}
                />
              </div>
              <UISpace wrap size={6}>
                <UITag>{record.kind}</UITag>
                <UITypographyText code style={{ fontSize: 12 }}>{record.version}</UITypographyText>
                <UITypographyText type="secondary" style={{ fontSize: 12 }}>
                  platform {record.platformRange}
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
                    checkedChildren="Breaking"
                    unCheckedChildren="Drop-in"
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
                    Edit note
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
