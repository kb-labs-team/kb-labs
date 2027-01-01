/**
 * @module @kb-labs/studio-app/pages/project-quotas-tab
 *
 * Project Quotas spoke rendered under `/projects/:projectId/access?tab=quotas`.
 * Shows project ceiling readout, pending boost-requests (Approve / Decline),
 * own-project member / AutomationGrant / PlatformApp sub-limits editor, and
 * Storage Cleanup ("Manage files / Free space") trigger.
 */

import * as React from 'react';
import { WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UICheckbox,
  UIConfirmModal,
  UIDrawer,
  UIEmptyState,
  UIField,
  UIIcon,
  UIInput,
  UIModal,
  UISegmented,
  UISelect,
  UISkeletonTable,
  UITag,
} from '@kb-labs/studio-ui-kit';
import { useAuth } from '@/auth/auth-provider';
import {
  approveProjectBoostRequest,
  bytesToEditable,
  computeBarSegments,
  createProjectQuotaPolicy,
  declineProjectBoostRequest,
  deleteProjectQuotaPolicy,
  deleteProjectStoragePrefixes,
  extractQuotaErrorMessage,
  fetchProjectQuotas,
  fetchProjectStorageBreakdown,
  formatBytesHuman,
  formatCanonicalValue,
  formatUtcResetShort,
  getAllowedWindowsForMetric,
  getQuotaMetricMeta,
  nanoUsdToEditableString,
  parseBytesToCanonical,
  parseDecimalUsdToNano,
  QUOTA_METRICS_META,
  safeBigInt,
  updateProjectQuotaPolicy,
  type ProjectQuotasResponseDto,
  type QuotaBalanceViewDto,
  type QuotaMetric,
  type QuotaMode,
  type QuotaPolicyDto,
  type QuotaScopeType,
  type QuotaWindow,
  type StorageBreakdownResponseDto,
} from '@/modules/admin/quotas-api';
import styles from './quotas.module.css';

type SubScope = 'user' | 'automation' | 'app';

interface SubEditorState {
  mode: 'create' | 'edit';
  policy: QuotaPolicyDto | null;
  scopeType: SubScope;
  scopeId: string;
  metric: QuotaMetric;
  window: QuotaWindow;
  policyMode: QuotaMode;
  limitValue: string;
  limitUnit: 'GiB' | 'MiB' | 'B' | 'k' | 'raw';
}

const WINDOW_FALLBACKS: Record<QuotaWindow, string> = {
  minute: 'Per minute',
  hour: 'Per hour',
  day: 'Daily (UTC)',
  calendar_month: 'Monthly (UTC)',
  per_call: 'Per request',
  per_execution: 'Per execution',
  gauge: 'Current total',
};

const SCOPE_FALLBACKS: Partial<Record<QuotaScopeType, string>> = {
  project: 'Project',
  user_default: 'Member default',
  user: 'Member',
  automation: 'Automation',
  app: 'Platform app',
};

export interface ProjectQuotasTabProps {
  projectId: string;
}

export function ProjectQuotasTab({ projectId }: ProjectQuotasTabProps) {
  const { t } = useLocale();
  const auth = useAuth();
  const canWrite =
    auth.status === 'authenticated' &&
    (auth.permissions.has(WILDCARD_PERMISSION) || auth.permissions.has('quotas:write'));

  const [data, setData] = React.useState<ProjectQuotasResponseDto | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [busyKey, setBusyKey] = React.useState<string | null>(null);

  // Sub-limit drawer editor
  const [editor, setEditor] = React.useState<SubEditorState | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [drawerError, setDrawerError] = React.useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = React.useState(false);

  // Storage cleanup modal
  const [cleanupOpen, setCleanupOpen] = React.useState(false);
  const [breakdown, setBreakdown] = React.useState<StorageBreakdownResponseDto | null>(null);
  const [breakdownLoading, setBreakdownLoading] = React.useState(false);
  const [breakdownError, setBreakdownError] = React.useState<string | null>(null);
  const [selectedPrefixes, setSelectedPrefixes] = React.useState<Set<string>>(() => new Set());
  const [deletingPrefixes, setDeletingPrefixes] = React.useState(false);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetchProjectQuotas(projectId);
      setData(response);
    } catch (err) {
      setError(
        extractQuotaErrorMessage(
          err,
          t('projects.quotas.loadError', undefined, 'Failed to load project quotas.'),
        ),
      );
    } finally {
      setLoading(false);
    }
  }, [projectId, t]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const balanceByPolicyId = React.useMemo(() => {
    const map = new Map<string, QuotaBalanceViewDto>();
    for (const b of data?.balances ?? []) {
      map.set(b.policyId, b);
    }
    return map;
  }, [data?.balances]);

  const metricLabel = (metric: QuotaMetric): string => {
    const meta = getQuotaMetricMeta(metric);
    return t(meta.labelKey, undefined, meta.fallbackLabel);
  };

  const scopeLabel = (scopeType: QuotaScopeType): string =>
    t(`admin.quotas.scopes.${scopeType}`, undefined, SCOPE_FALLBACKS[scopeType] ?? scopeType);

  const resolveEntityLabel = (id: string): string => data?.entityLabels?.[id] ?? id;

  const handleBoostAction = async (requestId: string, decision: 'approve' | 'decline') => {
    setBusyKey(`${decision}:${requestId}`);
    setError(null);
    setNotice(null);
    try {
      if (decision === 'approve') {
        await approveProjectBoostRequest(projectId, requestId);
        setNotice(t('projects.quotas.boostApproved', undefined, 'Boost request approved.'));
      } else {
        await declineProjectBoostRequest(projectId, requestId);
        setNotice(t('projects.quotas.boostDeclined', undefined, 'Boost request declined.'));
      }
      await load();
    } catch (err) {
      setError(
        extractQuotaErrorMessage(
          err,
          t('projects.quotas.boostActionError', undefined, 'Could not resolve boost request.'),
        ),
      );
    } finally {
      setBusyKey(null);
    }
  };

  const openCreateSubLimit = () => {
    setDrawerError(null);
    setEditor({
      mode: 'create',
      policy: null,
      scopeType: 'user',
      scopeId: '',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      policyMode: 'hard',
      limitValue: '10',
      limitUnit: 'raw',
    });
  };

  const openEditSubLimit = (policy: QuotaPolicyDto) => {
    const meta = getQuotaMetricMeta(policy.metric);
    const editableBytes = meta.unitKind === 'bytes' ? bytesToEditable(policy.limitCanonical) : null;
    const isVectors = meta.unitKind === 'vectors';
    const rawNum = /^\d+$/.test(policy.limitCanonical) ? BigInt(policy.limitCanonical) : 0n;
    const useK = isVectors && rawNum >= 1000n && rawNum % 1000n === 0n;
    setDrawerError(null);
    setEditor({
      mode: 'edit',
      policy,
      scopeType:
        policy.scopeType === 'automation' || policy.scopeType === 'app' ? policy.scopeType : 'user',
      scopeId: policy.scopeId,
      metric: policy.metric,
      window: policy.window,
      policyMode: policy.mode,
      limitValue:
        meta.unitKind === 'usd'
          ? nanoUsdToEditableString(policy.limitCanonical)
          : editableBytes
            ? editableBytes.value
            : useK
              ? (rawNum / 1000n).toString()
              : policy.limitCanonical,
      limitUnit: editableBytes ? editableBytes.unit : useK ? 'k' : 'raw',
    });
  };

  const handleSaveSubLimit = async () => {
    if (!editor) {
      return;
    }
    const meta = getQuotaMetricMeta(editor.metric);
    const trimmedScopeId = editor.scopeId.trim();
    if (editor.mode === 'create' && !trimmedScopeId) {
      setDrawerError(t('projects.quotas.scopeIdRequired', undefined, 'Enter a member, automation, or app ID.'));
      return;
    }
    let limitCanonical: string | null = null;
    let limitUsd: string | undefined;
    if (meta.unitKind === 'usd') {
      limitCanonical = parseDecimalUsdToNano(editor.limitValue);
      limitUsd = editor.limitValue.trim().replace(/^\$/, '').replace(/,/g, '');
    } else if (meta.unitKind === 'bytes') {
      const byteUnit = editor.limitUnit === 'GiB' || editor.limitUnit === 'MiB' || editor.limitUnit === 'B'
        ? editor.limitUnit
        : 'GiB';
      limitCanonical = parseBytesToCanonical(editor.limitValue, byteUnit);
    } else if (meta.unitKind === 'vectors' && editor.limitUnit === 'k') {
      const trimmed = editor.limitValue.trim();
      if (/^\d+(?:\.\d{1,3})?$/.test(trimmed)) {
        const [whole = '0', frac = ''] = trimmed.split('.');
        limitCanonical = (BigInt(whole) * 1000n + BigInt(frac.padEnd(3, '0'))).toString();
      }
    } else if (/^\d+$/.test(editor.limitValue.trim())) {
      limitCanonical = BigInt(editor.limitValue.trim()).toString();
    }

    if (limitCanonical === null) {
      setDrawerError(t('admin.quotas.validation.invalidLimit', undefined, 'Enter a valid non-negative limit value.'));
      return;
    }

    setSaving(true);
    setDrawerError(null);
    try {
      const payload = {
        scopeType: editor.scopeType,
        scopeId: trimmedScopeId || editor.policy?.scopeId,
        projectId,
        resource: meta.resource,
        metric: editor.metric,
        window: editor.window,
        mode: editor.policyMode,
        ...(limitUsd !== undefined ? { limitUsd } : { limitCanonical }),
      };
      if (editor.mode === 'create') {
        await createProjectQuotaPolicy(projectId, payload);
        setNotice(t('projects.quotas.subLimitCreated', undefined, 'Project sub-limit created.'));
      } else if (editor.policy) {
        await updateProjectQuotaPolicy(projectId, editor.policy.policyId, payload);
        setNotice(t('projects.quotas.subLimitUpdated', undefined, 'Project sub-limit updated.'));
      }
      setEditor(null);
      await load();
    } catch (err) {
      setDrawerError(
        extractQuotaErrorMessage(err, t('admin.quotas.saveError', undefined, 'Failed to save quota policy.')),
      );
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDeleteSubLimit = async () => {
    if (!editor?.policy) {
      return;
    }
    setSaving(true);
    try {
      await deleteProjectQuotaPolicy(projectId, editor.policy.policyId);
      setConfirmDelete(false);
      setEditor(null);
      setNotice(t('projects.quotas.subLimitDeleted', undefined, 'Sub-limit removed.'));
      await load();
    } catch (err) {
      setConfirmDelete(false);
      setDrawerError(
        extractQuotaErrorMessage(err, t('admin.quotas.deleteError', undefined, 'Failed to remove quota policy.')),
      );
    } finally {
      setSaving(false);
    }
  };

  const openStorageCleanup = async () => {
    setCleanupOpen(true);
    setBreakdownLoading(true);
    setBreakdownError(null);
    setSelectedPrefixes(new Set());
    try {
      const result = await fetchProjectStorageBreakdown(projectId);
      setBreakdown(result);
    } catch (err) {
      setBreakdownError(
        extractQuotaErrorMessage(
          err,
          t('projects.quotas.storageLoadError', undefined, 'Failed to inspect project storage usage.'),
        ),
      );
    } finally {
      setBreakdownLoading(false);
    }
  };

  const handleDeleteSelectedPrefixes = async () => {
    if (selectedPrefixes.size === 0) {
      return;
    }
    setDeletingPrefixes(true);
    setBreakdownError(null);
    try {
      const res = await deleteProjectStoragePrefixes(projectId, [...selectedPrefixes]);
      setNotice(
        t(
          'projects.quotas.storageCleaned',
          { bytes: formatBytesHuman(res.reclaimedBytes) },
          'Storage cleanup completed ({bytes} reclaimed).',
        ),
      );
      setCleanupOpen(false);
      await load();
    } catch (err) {
      setBreakdownError(
        extractQuotaErrorMessage(
          err,
          t('projects.quotas.storageDeleteError', undefined, 'Failed to delete selected storage prefixes.'),
        ),
      );
    } finally {
      setDeletingPrefixes(false);
    }
  };

  const renderPolicyRow = (policy: QuotaPolicyDto, interactive: boolean) => {
    const balance = balanceByPolicyId.get(policy.policyId);
    const segs = balance ? computeBarSegments(balance) : { settledPct: 0, heldPct: 0, availablePct: 100 };
    const pct = balance?.percentUsed ?? 0;
    const isExhausted = balance?.health === 'exhausted';
    const isApproaching = balance?.health === 'approaching';
    return (
      <div
        key={policy.policyId}
        className={`${styles.policyRow} ${interactive ? '' : styles.policyRowReadonly}`}
        role={interactive ? 'button' : undefined}
        tabIndex={interactive ? 0 : undefined}
        onClick={interactive ? () => openEditSubLimit(policy) : undefined}
        onKeyDown={
          interactive
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  openEditSubLimit(policy);
                }
              }
            : undefined
        }
      >
        <div className={styles.rowMain}>
          <div className={styles.rowTitleLine}>
            <span className={styles.rowTitle}>{metricLabel(policy.metric)}</span>
            <UITag variant={policy.mode === 'hard' ? 'default' : 'warning'}>
              {policy.mode === 'hard'
                ? t('admin.quotas.modeHard', undefined, 'Hard')
                : t('admin.quotas.modeWarn', undefined, 'Warn')}
            </UITag>
          </div>
          <span className={styles.rowSubline}>
            {scopeLabel(policy.scopeType)}
            {policy.scopeType !== 'project' ? ` · ${resolveEntityLabel(policy.scopeId)}` : ''} ·{' '}
            {t(`admin.quotas.windows.${policy.window}`, undefined, WINDOW_FALLBACKS[policy.window])}
          </span>
        </div>

        <div className={styles.rowMeter}>
          <div className={styles.barTrack} aria-hidden="true">
            <div
              className={`${styles.barSettled} ${
                isExhausted ? styles.barSettledError : isApproaching ? styles.barSettledWarning : ''
              }`}
              style={{ width: `${segs.settledPct}%` }}
            />
            {segs.heldPct > 0 && <div className={styles.barHeld} style={{ width: `${segs.heldPct}%` }} />}
          </div>
          <div className={styles.barLegend}>
            <span>
              <span
                className={`${styles.barDot} ${
                  safeBigInt(balance?.settledNano ?? '0') > 0n ? styles.dotSettled : styles.dotMuted
                }`}
              />
              {t('admin.quotas.legendSettled', undefined, 'Settled')}{' '}
              <span className={styles.barLegendPrimary}>
                {formatCanonicalValue(policy.metric, balance?.settledNano ?? '0')}
              </span>
            </span>
            <span>
              <span
                className={`${styles.barDot} ${
                  safeBigInt(balance?.heldNano ?? '0') > 0n ? styles.dotHeld : styles.dotMuted
                }`}
              />
              {t('admin.quotas.legendReserved', undefined, 'Reserved')}{' '}
              {formatCanonicalValue(policy.metric, balance?.heldNano ?? '0')}
            </span>
            <span className={styles.barLegendItemEnd}>
              <span className={`${styles.barDot} ${styles.dotAvailable}`} />
              {t('admin.quotas.legendAvailable', undefined, 'Available')}{' '}
              {formatCanonicalValue(policy.metric, balance?.availableNano ?? policy.limitCanonical)}
            </span>
          </div>
        </div>

        <div className={styles.rowMetaRight}>
          <span className={styles.rowPct}>{pct}%</span>
          <span className={styles.rowReset}>
            {balance
              ? formatUtcResetShort(
                  balance.resetsAt,
                  t('admin.quotas.noResetShort', undefined, 'no reset'),
                )
              : ''}
          </span>
        </div>
      </div>
    );
  };

  if (loading) {
    return <UISkeletonTable columns={['2fr', '2fr', '110px']} rows={4} />;
  }

  if (error && !data) {
    return (
      <div className={styles.calmEmptyCard}>
        <UIAlert variant="error" showIcon message={error} />
        <div className={styles.calmActions}>
          <UIButton icon={<UIIcon name="refresh" size="sm" />} onClick={() => void load()}>
            {t('admin.quotas.retry', undefined, 'Retry')}
          </UIButton>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.root}>
      {data?.volatileKvWarning && (
        <UIAlert
          variant="warning"
          showIcon
          message={t(
            'admin.quotas.degradedVolatileKv',
            undefined,
            'Rate-limit counters are running in volatile memory mode. Durable spend caps remain active, but burst RPM counters reset on restart.',
          )}
        />
      )}
      {error && <UIAlert variant="error" showIcon message={error} />}
      {notice && (
        <div role="status">
          <UIAlert variant="success" showIcon message={notice} />
        </div>
      )}

      {/* Project ceiling readout */}
      <section className={styles.group}>
        <div className={styles.groupHeader}>
          <h2 className={styles.groupTitle}>
            {t('projects.quotas.ceilingTitle', undefined, 'Project ceiling')}
          </h2>
          <UIButton
            size="small"
            icon={<UIIcon name="hard-drive" size="sm" />}
            onClick={() => void openStorageCleanup()}
          >
            {t('projects.quotas.manageFiles', undefined, 'Manage files / Free space')}
          </UIButton>
        </div>
        {data && data.ceiling.length > 0 ? (
          <div className={styles.groupList}>
            {data.ceiling.map((policy) => renderPolicyRow(policy, false))}
          </div>
        ) : (
          <div className={styles.groupList}>
            <div className={styles.compactEmptyRow}>
              <p className={styles.compactEmptyTitle}>
                {t('projects.quotas.noCeilingTitle', undefined, 'No project-specific ceiling')}
              </p>
              <p className={styles.compactEmptyDesc}>
                {t(
                  'projects.quotas.noCeilingDesc',
                  undefined,
                  'This project inherits organization defaults unless an explicit ceiling is set.',
                )}
              </p>
            </div>
          </div>
        )}
      </section>

      {/* Pending boost requests */}
      {data && data.pendingBoostRequests.length > 0 && (
        <section className={styles.group}>
          <h2 className={styles.groupTitle}>
            {t('projects.quotas.boostRequestsTitle', undefined, 'Pending boost requests')}
          </h2>
          <div className={styles.groupList}>
            {data.pendingBoostRequests.map((req) => (
              <div key={req.requestId} className={styles.boostRow}>
                <div className={styles.rowMain}>
                  <div className={styles.rowTitleLine}>
                    <span className={styles.rowTitle}>
                      {metricLabel(req.metric)} +{formatCanonicalValue(req.metric, req.requestedDeltaCanonical)}
                    </span>
                    <UITag variant="warning">{scopeLabel(req.scopeType)}</UITag>
                  </div>
                  <span className={styles.rowSubline}>
                    <span title={req.requestedBy}>{resolveEntityLabel(req.requestedBy)}</span> · {req.reason}
                  </span>
                </div>
                {canWrite && (
                  <div className={styles.boostActions}>
                    <UIButton
                      size="small"
                      variant="primary"
                      icon={<UIIcon name="check" size="sm" />}
                      loading={busyKey === `approve:${req.requestId}`}
                      disabled={busyKey !== null}
                      onClick={() => void handleBoostAction(req.requestId, 'approve')}
                    >
                      {t('projects.quotas.approve', undefined, 'Approve')}
                    </UIButton>
                    <UIButton
                      size="small"
                      loading={busyKey === `decline:${req.requestId}`}
                      disabled={busyKey !== null}
                      onClick={() => void handleBoostAction(req.requestId, 'decline')}
                    >
                      {t('projects.quotas.decline', undefined, 'Decline')}
                    </UIButton>
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Own-project member / AutomationGrant / PlatformApp sub-limits */}
      <section className={styles.group}>
        <div className={styles.groupHeader}>
          <h2 className={styles.groupTitle}>
            {t('projects.quotas.subLimitsTitle', undefined, 'Member, automation & app sub-limits')}
          </h2>
          {canWrite && (
            <UIButton size="small" icon={<UIIcon name="plus" size="sm" />} onClick={openCreateSubLimit}>
              {t('projects.quotas.addSubLimit', undefined, 'Add sub-limit')}
            </UIButton>
          )}
        </div>
        {data && data.subLimits.length > 0 ? (
          <div className={styles.groupList}>
            {data.subLimits.map((policy) => renderPolicyRow(policy, canWrite))}
          </div>
        ) : (
          <div className={styles.groupList}>
            <div className={styles.compactEmptyRow}>
              <p className={styles.compactEmptyTitle}>
                {t('projects.quotas.noSubLimitsTitle', undefined, 'No project sub-limits')}
              </p>
              <p className={styles.compactEmptyDesc}>
                {t(
                  'projects.quotas.noSubLimitsDesc',
                  undefined,
                  'Add caps for individual members, automations, or platform apps inside this project.',
                )}
              </p>
            </div>
          </div>
        )}
      </section>

      {/* Sub-limit UIDrawer editor */}
      <UIDrawer
        open={Boolean(editor)}
        width={480}
        mobileBottomSheet
        title={
          editor?.mode === 'edit' && editor.policy
            ? `${metricLabel(editor.policy.metric)} · ${editor.policy.scopeId}`
            : t('projects.quotas.addSubLimit', undefined, 'Add sub-limit')
        }
        onClose={() => {
          if (!saving) {
            setEditor(null);
          }
        }}
        footer={
          editor ? (
            <div className={styles.drawerFooter}>
              <div>
                {editor.mode === 'edit' && editor.policy && (
                  <UIButton danger variant="text" disabled={saving} onClick={() => setConfirmDelete(true)}>
                    {t('admin.quotas.removeLimit', undefined, 'Remove limit')}
                  </UIButton>
                )}
              </div>
              <div className={styles.drawerFooterActions}>
                <UIButton disabled={saving} onClick={() => setEditor(null)}>
                  {t('common.cancel', undefined, 'Cancel')}
                </UIButton>
                <UIButton variant="primary" loading={saving} onClick={() => void handleSaveSubLimit()}>
                  {t('admin.quotas.savePolicy', undefined, 'Save limit')}
                </UIButton>
              </div>
            </div>
          ) : undefined
        }
      >
        {editor && (
          <div className={styles.drawerBody}>
            {drawerError && <UIAlert variant="error" showIcon message={drawerError} />}
            <UIField label={t('projects.quotas.fieldTargetType', undefined, 'Target type')} htmlFor="proj-quota-scope">
              <UISelect
                id="proj-quota-scope"
                fullWidth
                disabled={editor.mode === 'edit'}
                value={editor.scopeType}
                options={[
                  { value: 'user', label: t('admin.quotas.scopes.user', undefined, 'Member') },
                  { value: 'automation', label: t('admin.quotas.scopes.automation', undefined, 'Automation') },
                  { value: 'app', label: t('admin.quotas.scopes.app', undefined, 'Platform app') },
                ]}
                onChange={(val) => setEditor((prev) => (prev ? { ...prev, scopeType: val as SubScope } : prev))}
              />
            </UIField>
            <UIField label={t('projects.quotas.fieldTargetId', undefined, 'Target ID')} htmlFor="proj-quota-scope-id">
              <UIInput
                id="proj-quota-scope-id"
                disabled={editor.mode === 'edit'}
                placeholder={editor.scopeType === 'user' ? 'user-id' : editor.scopeType === 'app' ? 'app_…' : 'grant-id'}
                value={editor.scopeId}
                onChange={(val) => setEditor((prev) => (prev ? { ...prev, scopeId: val } : prev))}
              />
            </UIField>
            <UIField label={t('admin.quotas.fieldMetric', undefined, 'Resource limit')} htmlFor="proj-quota-metric">
              <UISelect
                id="proj-quota-metric"
                fullWidth
                disabled={editor.mode === 'edit'}
                value={editor.metric}
                options={QUOTA_METRICS_META.map((m) => ({
                  value: m.metric,
                  label: t(m.labelKey, undefined, m.fallbackLabel),
                }))}
                onChange={(val) => {
                  const m = val as QuotaMetric;
                  const meta = getQuotaMetricMeta(m);
                  setEditor((prev) =>
                    prev
                      ? {
                          ...prev,
                          metric: m,
                          window: meta.defaultWindow,
                          limitUnit: meta.unitKind === 'bytes' ? 'GiB' : meta.unitKind === 'vectors' ? 'k' : 'raw',
                        }
                      : prev,
                  );
                }}
              />
            </UIField>
            <UIField
              label={
                getQuotaMetricMeta(editor.metric).unitKind === 'usd'
                  ? t('admin.quotas.fieldLimitUsd', undefined, 'Limit (USD)')
                  : getQuotaMetricMeta(editor.metric).unitKind === 'bytes'
                    ? t('admin.quotas.fieldLimitStorage', undefined, 'Limit (storage size)')
                    : getQuotaMetricMeta(editor.metric).unitKind === 'vectors'
                      ? t('admin.quotas.fieldLimitVectors', undefined, 'Limit (vectors)')
                      : t('admin.quotas.fieldLimitCount', undefined, 'Limit')
              }
              htmlFor="proj-quota-limit"
            >
              {getQuotaMetricMeta(editor.metric).unitKind === 'bytes' ? (
                <div className={styles.unitRow}>
                  <UIInput
                    id="proj-quota-limit"
                    className={styles.tabular}
                    value={editor.limitValue}
                    onChange={(val) => setEditor((prev) => (prev ? { ...prev, limitValue: val } : prev))}
                  />
                  <UISelect
                    value={editor.limitUnit}
                    options={[
                      { value: 'GiB', label: 'GiB' },
                      { value: 'MiB', label: 'MiB' },
                      { value: 'B', label: 'Bytes' },
                    ]}
                    onChange={(val) =>
                      setEditor((prev) => (prev ? { ...prev, limitUnit: val as 'GiB' | 'MiB' | 'B' } : prev))
                    }
                  />
                </div>
              ) : getQuotaMetricMeta(editor.metric).unitKind === 'vectors' ? (
                <div className={styles.unitRow}>
                  <UIInput
                    id="proj-quota-limit"
                    className={styles.tabular}
                    value={editor.limitValue}
                    onChange={(val) => setEditor((prev) => (prev ? { ...prev, limitValue: val } : prev))}
                  />
                  <UISelect
                    value={editor.limitUnit}
                    options={[
                      { value: 'k', label: t('admin.quotas.unitKVectors', undefined, 'k vectors') },
                      { value: 'raw', label: t('admin.quotas.unitVectors', undefined, 'vectors') },
                    ]}
                    onChange={(val) =>
                      setEditor((prev) => (prev ? { ...prev, limitUnit: val as 'k' | 'raw' } : prev))
                    }
                  />
                </div>
              ) : (
                <UIInput
                  id="proj-quota-limit"
                  className={styles.tabular}
                  value={editor.limitValue}
                  onChange={(val) => setEditor((prev) => (prev ? { ...prev, limitValue: val } : prev))}
                />
              )}
            </UIField>
            <UIField label={t('admin.quotas.fieldWindow', undefined, 'Reset window')} htmlFor="proj-quota-window">
              <UISelect
                id="proj-quota-window"
                fullWidth
                value={editor.window}
                options={getAllowedWindowsForMetric(editor.metric).map((w) => ({
                  value: w,
                  label: t(`admin.quotas.windows.${w}`, undefined, WINDOW_FALLBACKS[w]),
                }))}
                onChange={(val) => setEditor((prev) => (prev ? { ...prev, window: val as QuotaWindow } : prev))}
              />
            </UIField>
            <UIField label={t('admin.quotas.fieldMode', undefined, 'Enforcement mode')}>
              <UISegmented
                value={editor.policyMode}
                options={[
                  { value: 'hard', label: t('admin.quotas.modeHard', undefined, 'Hard') },
                  { value: 'warn', label: t('admin.quotas.modeWarn', undefined, 'Warn') },
                ]}
                onChange={(val) => setEditor((prev) => (prev ? { ...prev, policyMode: val as QuotaMode } : prev))}
              />
            </UIField>
          </div>
        )}
      </UIDrawer>

      {/* Storage cleanup modal */}
      <UIModal
        open={cleanupOpen}
        title={t('projects.quotas.storageModalTitle', undefined, 'Manage files & free space')}
        onCancel={() => {
          if (!deletingPrefixes) {
            setCleanupOpen(false);
          }
        }}
        footer={[
          <UIButton key="cancel" disabled={deletingPrefixes} onClick={() => setCleanupOpen(false)}>
            {t('common.cancel', undefined, 'Cancel')}
          </UIButton>,
          breakdown?.canDeletePrefixes ? (
            <UIButton
              key="delete"
              danger
              variant="primary"
              loading={deletingPrefixes}
              disabled={selectedPrefixes.size === 0}
              onClick={() => void handleDeleteSelectedPrefixes()}
            >
              {t('projects.quotas.deleteSelected', undefined, 'Delete selected prefixes')}
            </UIButton>
          ) : null,
        ]}
      >
        <div className={styles.drawerBody}>
          {breakdownLoading && <UISkeletonTable columns={['2fr', '100px']} rows={3} />}
          {breakdownError && <UIAlert variant="error" showIcon message={breakdownError} />}
          {!breakdownLoading && breakdown && !breakdown.providerConfigured && (
            <UIAlert
              variant="info"
              showIcon
              message={t(
                'projects.quotas.storageNotConfigured',
                undefined,
                'Storage prefix breakdown is not enabled on this deployment.',
              )}
            />
          )}
          {!breakdownLoading && breakdown && breakdown.providerConfigured && breakdown.prefixes.length === 0 && (
            <UIEmptyState
              title={t('projects.quotas.storageEmptyTitle', undefined, 'No stored prefixes')}
              description={t(
                'projects.quotas.storageEmptyDesc',
                undefined,
                'This project currently uses 0 B of tracked object storage.',
              )}
            />
          )}
          {!breakdownLoading && breakdown && breakdown.prefixes.length > 0 && (
            <>
              <div className={styles.rowSubline}>
                {t(
                  'projects.quotas.storageTotal',
                  { size: formatBytesHuman(breakdown.totalBytes) },
                  'Total tracked storage: {size}',
                )}
              </div>
              <div className={styles.diffList}>
                {breakdown.prefixes.map((entry) => (
                  <div key={entry.prefix} className={styles.diffRow}>
                    <UICheckbox
                      disabled={!breakdown.canDeletePrefixes}
                      checked={selectedPrefixes.has(entry.prefix)}
                      onChange={(checked) => {
                        setSelectedPrefixes((prev) => {
                          const next = new Set(prev);
                          if (checked) {
                            next.add(entry.prefix);
                          } else {
                            next.delete(entry.prefix);
                          }
                          return next;
                        });
                      }}
                    >
                      <span>{entry.prefix}</span>
                    </UICheckbox>
                    <span className={styles.diffValues}>
                      {formatBytesHuman(entry.bytes)}
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </UIModal>

      <UIConfirmModal
        open={confirmDelete}
        title={t('admin.quotas.confirmDeleteFallback', undefined, 'Remove limit?')}
        description={t(
          'admin.quotas.confirmDeleteDescription',
          undefined,
          'This removes the policy at this scope. Broader installation or organization limits will continue to apply.',
        )}
        confirmLabel={t('admin.quotas.removeLimit', undefined, 'Remove limit')}
        danger
        loading={saving}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={handleConfirmDeleteSubLimit}
      />
    </div>
  );
}
