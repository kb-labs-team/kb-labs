/**
 * Step 6: Live execution — 4-track status & digest progress, failure details,
 * idempotent resume action, and rollback preview panel (previous pointers,
 * immutable published versions preserved).
 */

import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UICard,
  UIConfirmModal,
  UICopyButton,
  UIEmptyState,
  UIField,
  UIInput,
  UIKeyValueList,
  UIMetricStrip,
  UISkeleton,
  UISpace,
  UIStatusBadge,
  UITable,
  UITag,
  UITimestamp,
  UITypographyText,
  formatErrorMessage,
  formatShortSha,
  useAsyncAction,
  useMutateData,
  usePluginI18n,
  type UITableColumn,
} from '@kb-labs/sdk/studio';
import type {
  ReleaseTrainApproval,
  ReleaseTrainManifest,
  ReleaseTrainRollbackReceipt,
  TrainRollbackRequest,
  TrainRollbackResponse,
  TrainRunRequest,
  TrainRunResponse,
  TrainStatusResponse,
} from '../../../contracts/index.js';
import {
  TRACK_DISPLAY_LABELS,
  buildRollbackPreview,
  createBrowserApprovalBinding,
  type ImmutableVersionRow,
  type RollbackPointerPreviewRow,
} from './train-logic';

export interface ExecutionStepProps {
  activeTrainId: string;
  plan: ReleaseTrainManifest | null;
  status: TrainStatusResponse | null;
  statusLoading: boolean;
  statusError: unknown;
  lastRun: TrainRunResponse | null;
  lastApproval: ReleaseTrainApproval | null;
  approvedBy: string;
  executor?: 'github' | 'stub';
  onRefreshStatus: () => void;
  onRunUpdated: (result: TrainRunResponse) => void;
  onRollbackComplete: (receipt: ReleaseTrainRollbackReceipt) => void;
  onGoToScope: () => void;
}

const TRACK_STATUS_VARIANT: Record<string, 'default' | 'success' | 'warning' | 'error'> = {
  completed: 'success',
  simulated: 'success',
  skipped: 'default',
  pending: 'warning',
  failed: 'error',
};

export function ExecutionStep({
  activeTrainId,
  plan,
  status,
  statusLoading,
  statusError,
  lastRun,
  lastApproval,
  approvedBy,
  executor = 'github',
  onRefreshStatus,
  onRunUpdated,
  onRollbackComplete,
  onGoToScope,
}: ExecutionStepProps) {
  const { t } = usePluginI18n('@kb-labs/release');
  const [rollbackOpen, setRollbackOpen] = React.useState(false);
  const [rollbackReason, setRollbackReason] = React.useState('');
  const [rollbackActor, setRollbackActor] = React.useState(approvedBy || lastApproval?.approvedBy || '');

  React.useEffect(() => {
    if (!rollbackActor && (approvedBy || lastApproval?.approvedBy)) {
      setRollbackActor(approvedBy || lastApproval?.approvedBy || '');
    }
  }, [approvedBy, lastApproval?.approvedBy, rollbackActor]);

  const trainId = status?.trainId ?? plan?.trainId ?? activeTrainId;
  const resumeUrl = trainId ? `/v1/plugins/release/trains/${encodeURIComponent(trainId)}/resume` : '';
  const rollbackUrl = trainId ? `/v1/plugins/release/trains/${encodeURIComponent(trainId)}/rollback` : '';

  const { mutateAsync: resumeTrain } = useMutateData<TrainRunRequest, TrainRunResponse>(resumeUrl, 'POST');
  const { mutateAsync: rollbackTrain } = useMutateData<TrainRollbackRequest, TrainRollbackResponse>(rollbackUrl, 'POST');

  const resolveApproval = async (): Promise<ReleaseTrainApproval> => {
    if (lastApproval && plan && lastApproval.planSha256 === plan.planSha256) {
      return lastApproval;
    }
    if (plan && (rollbackActor.trim() || approvedBy.trim())) {
      return createBrowserApprovalBinding(plan, rollbackActor.trim() || approvedBy.trim());
    }
    throw new Error('Explicit approval bound to planSha256 is required. Re-confirm in Step 5 first.');
  };

  const resumeAction = useAsyncAction(
    async () => {
      const approval = await resolveApproval();
      return resumeTrain({ approval, executor });
    },
    {
      errorMode: 'inline',
      successMessage: (res) =>
        t('train.execution.resumeSuccess', { trainId: res.trainId, state: res.state }, `Resumed ${res.trainId}: state "${res.state}"`),
      onSuccess: (res) => {
        onRunUpdated(res);
        onRefreshStatus();
      },
    },
  );

  const rollbackAction = useAsyncAction(
    async () => {
      const reason = rollbackReason.trim();
      const actor = rollbackActor.trim();
      if (!reason) {
        throw new Error('Provide a rollback reason for the audit receipt.');
      }
      if (!actor) {
        throw new Error('Provide requestedBy identity for the rollback receipt.');
      }
      const approval = await resolveApproval();
      return rollbackTrain({ approval, reason, requestedBy: actor });
    },
    {
      errorMode: 'inline',
      successMessage: (receipt) =>
        t('train.execution.rollbackSuccess', { receiptId: receipt.receiptId }, `Rollback receipt ${receipt.receiptId} recorded`),
      onSuccess: (receipt) => {
        setRollbackOpen(false);
        setRollbackReason('');
        onRollbackComplete(receipt);
        onRefreshStatus();
      },
    },
  );

  if (!trainId) {
    return (
      <UICard>
        <UIEmptyState
          title={t('train.execution.noTrainTitle', undefined, 'No active release')}
          description={t('train.execution.noTrainDesc', undefined, 'Create or load a release in Step 1 to monitor progress.')}
          action={
            <UIButton variant="primary" onClick={onGoToScope}>
              {t('train.empty.goToScope', undefined, 'Go to Scope & channel')}
            </UIButton>
          }
        />
      </UICard>
    );
  }

  if (statusLoading && !status && !plan) {
    return <UICard><UISkeleton active lines={6} /></UICard>;
  }

  const effectiveState = status?.state ?? lastRun?.state ?? plan?.state ?? 'planned';
  const trackRows = status?.tracks ?? lastRun?.tracks.map((t) => ({
    track: t.track,
    status: t.status,
    summary: t.actions[0] ?? TRACK_DISPLAY_LABELS[t.track],
    digest: t.digest,
    error: t.error,
  })) ?? [];

  const rollbackPreview = plan ? buildRollbackPreview(plan) : null;
  const receipts = status?.rollbackReceipts ?? [];
  const canResume = effectiveState === 'failed' || effectiveState === 'running';
  const failedTrack = trackRows.find((t) => t.status === 'failed');

  const trackColumns: UITableColumn<typeof trackRows[number]>[] = [
    {
      key: 'track',
      title: t('train.execution.colTrack', undefined, 'Track'),
      dataIndex: 'track',
      width: 210,
      render: (track: keyof typeof TRACK_DISPLAY_LABELS) => (
        <UITypographyText strong>{t(`train.track.${track}`, undefined, TRACK_DISPLAY_LABELS[track] ?? track)}</UITypographyText>
      ),
    },
    {
      key: 'status',
      title: t('train.execution.colStatus', undefined, 'Status'),
      dataIndex: 'status',
      width: 130,
      render: (s: string) => (
        <UIStatusBadge status={s} variant={TRACK_STATUS_VARIANT[s] ?? 'default'} />
      ),
    },
    {
      key: 'summary',
      title: t('train.execution.colSummary', undefined, 'Summary'),
      dataIndex: 'summary',
      render: (summary: string, record) => (
        <div>
          <UITypographyText style={{ fontSize: 12 }}>{summary}</UITypographyText>
          {record.error && (
            <div>
              <UITypographyText type="danger" style={{ fontSize: 12 }}>
                {record.error}
              </UITypographyText>
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'digest',
      title: t('train.execution.colDigest', undefined, 'Digest'),
      dataIndex: 'digest',
      width: 160,
      render: (digest?: string) => (
        digest ? (
          <UISpace size={4}>
            <UITypographyText code style={{ fontSize: 12 }} title={digest}>
              {formatShortSha(digest, 10)}
            </UITypographyText>
            <UICopyButton value={digest} aria-label={`Copy digest ${digest}`} />
          </UISpace>
        ) : (
          <UITypographyText type="secondary">—</UITypographyText>
        )
      ),
    },
  ];

  const pointerColumns: UITableColumn<RollbackPointerPreviewRow>[] = [
    {
      key: 'pointer',
      title: t('train.execution.colPointer', undefined, 'Pointer'),
      dataIndex: 'pointer',
      render: (val: string) => <UITypographyText code style={{ fontSize: 12 }}>{val}</UITypographyText>,
    },
    {
      key: 'currentVersion',
      title: t('train.execution.colCurrent', undefined, 'Current'),
      dataIndex: 'currentVersion',
      render: (val: string) => <UITag variant="info">{val}</UITag>,
    },
    {
      key: 'restoreTo',
      title: t('train.execution.colRestoreTo', undefined, 'Will restore to'),
      dataIndex: 'restoreTo',
      render: (val: string) => <UITag variant="success">{val}</UITag>,
    },
  ];

  const immutableColumns: UITableColumn<ImmutableVersionRow>[] = [
    {
      key: 'target',
      title: t('train.execution.colTarget', undefined, 'Target'),
      dataIndex: 'target',
      width: 220,
      render: (val: string, record) => (
        <UISpace size={6}>
          <UITag>{t(`train.track.${record.track}`, undefined, record.track)}</UITag>
          <UITypographyText strong style={{ fontSize: 12 }}>{val}</UITypographyText>
        </UISpace>
      ),
    },
    {
      key: 'version',
      title: t('train.execution.colPreserved', undefined, 'Preserved version / tag'),
      dataIndex: 'version',
      width: 200,
      render: (val: string) => <UITypographyText code style={{ fontSize: 12 }}>{val}</UITypographyText>,
    },
    {
      key: 'reason',
      title: t('train.execution.colPolicy', undefined, 'Policy'),
      dataIndex: 'reason',
      render: (val: string) => <UITypographyText type="secondary" style={{ fontSize: 12 }}>{val}</UITypographyText>,
    },
  ];

  return (
    <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
      {statusError ? (
        <UIAlert
          variant="warning"
          showIcon
          message={t('train.execution.refreshError', { error: formatErrorMessage(statusError) }, `Unable to refresh status: ${formatErrorMessage(statusError)}`)}
          action={<UIButton size="small" onClick={onRefreshStatus}>{t('common.retry', undefined, 'Retry')}</UIButton>}
        />
      ) : null}

      <UIMetricStrip
        metrics={[
          {
            key: 'state',
            label: t('train.execution.metricState', undefined, 'State'),
            value: effectiveState,
            tone: effectiveState === 'promoted' ? 'success' : effectiveState === 'failed' ? 'error' : 'warning',
          },
          {
            key: 'channel',
            label: t('train.execution.metricChannel', undefined, 'Channel'),
            value: status?.channel ?? plan?.channel ?? '—',
          },
          {
            key: 'upgradeClass',
            label: t('train.execution.metricCompat', undefined, 'Compatibility'),
            value: status?.upgradeClass ?? plan?.compatibilityMatrix.upgradeClass ?? '—',
            tone: (status?.upgradeClass ?? plan?.compatibilityMatrix.upgradeClass) === 'breaking-migration'
              ? 'error'
              : 'success',
          },
          {
            key: 'marketplace',
            label: t('train.execution.metricExt', undefined, 'Extensions (publish / reused)'),
            value: status
              ? `${status.marketplaceSummary.published} / ${status.marketplaceSummary.reused}`
              : plan
                ? `${plan.marketplace.published.length} / ${plan.marketplace.reused.length}`
                : '—',
          },
        ]}
      />

      <UICard
        title={
          <UISpace wrap size={8}>
            <span>{t('train.execution.cardTitle', undefined, 'Track execution status')}</span>
            <UITypographyText code style={{ fontSize: 12 }}>{trainId}</UITypographyText>
          </UISpace>
        }
        extra={
          <UISpace wrap>
            <UIButton size="small" onClick={onRefreshStatus}>
              {t('train.execution.refresh', undefined, 'Refresh')}
            </UIButton>
            {canResume && (
              <UIButton
                size="small"
                variant="primary"
                loading={resumeAction.isPending}
                onClick={() => void resumeAction.run()}
              >
                {effectiveState === 'running'
                  ? t('train.execution.reconcile', undefined, 'Reconcile CI status')
                  : t('train.execution.resume', undefined, 'Resume from checkpoint')}
              </UIButton>
            )}
          </UISpace>
        }
      >
        <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
          {(failedTrack || lastRun?.error) && (
            <UIAlert
              variant="error"
              showIcon
              message={failedTrack
                ? t('train.execution.failedTrackTitle', { track: failedTrack.track }, `Track "${failedTrack.track}" failed`)
                : t('train.execution.failedTitle', undefined, 'Release failed')}
              description={failedTrack?.error ?? lastRun?.error ?? t('train.execution.failedDesc', undefined, 'Inspect the checkpoint error and resume once resolved.')}
            />
          )}

          {resumeAction.error && (
            <UIAlert variant="error" showIcon message={formatErrorMessage(resumeAction.error)} />
          )}

          {status?.updatedAt && (
            <UITypographyText type="secondary" style={{ fontSize: 12 }}>
              {t('train.execution.lastUpdated', undefined, 'Last updated')} <UITimestamp value={status.updatedAt} mode="relative" />
            </UITypographyText>
          )}

          <UITable
            ariaLabel={t('train.execution.cardTitle', undefined, 'Track execution status')}
            columns={trackColumns}
            dataSource={trackRows}
            rowKey="track"
            size="small"
            pagination={false}
            scroll={{ x: 'max-content' }}
            mobileCardRender={(record) => (
              <div
                style={{
                  padding: '12px 14px',
                  borderBottom: '1px solid var(--border-hairline, var(--border-primary))',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <UITypographyText strong>{t(`train.track.${record.track}`, undefined, TRACK_DISPLAY_LABELS[record.track] ?? record.track)}</UITypographyText>
                  <UIStatusBadge status={record.status} variant={TRACK_STATUS_VARIANT[record.status] ?? 'default'} />
                </div>
                <UITypographyText type="secondary" style={{ fontSize: 12 }}>{record.summary}</UITypographyText>
                {record.error && (
                  <UITypographyText type="danger" style={{ fontSize: 12 }}>{record.error}</UITypographyText>
                )}
              </div>
            )}
          />
        </UISpace>
      </UICard>

      <UICard
        title={t('train.execution.rollbackTitle', undefined, 'Rollback preview')}
        extra={
          <UIButton
            danger
            size="small"
            disabled={!plan}
            onClick={() => setRollbackOpen(true)}
          >
            {t('train.execution.rollbackAction', undefined, 'Rollback pointers')}
          </UIButton>
        }
      >
        <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
          <UIAlert
            variant="info"
            showIcon
            message={t('train.execution.rollbackInfoTitle', undefined, 'Published artifacts stay immutable')}
            description={t(
              'train.execution.rollbackInfoDesc',
              undefined,
              'Rollback restores previous channel pointers and records an audit receipt without deleting published versions.',
            )}
          />

          {rollbackAction.error && (
            <UIAlert variant="error" showIcon message={formatErrorMessage(rollbackAction.error)} />
          )}

          {rollbackPreview && rollbackPreview.pointers.length > 0 ? (
            <UITable<RollbackPointerPreviewRow>
              ariaLabel={t('train.execution.rollbackTitle', undefined, 'Rollback preview')}
              columns={pointerColumns}
              dataSource={rollbackPreview.pointers}
              rowKey="pointer"
              size="small"
              pagination={false}
              scroll={{ x: 'max-content' }}
              mobileCardRender={(record) => (
                <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border-hairline, var(--border-primary))' }}>
                  <UITypographyText code style={{ fontSize: 12 }}>{record.pointer}</UITypographyText>
                  <div style={{ marginTop: 4 }}>
                    <UITag variant="info">{record.currentVersion}</UITag> → <UITag variant="success">{record.restoreTo}</UITag>
                  </div>
                </div>
              )}
            />
          ) : (
            <UITypographyText type="secondary" style={{ fontSize: 12 }}>
              {plan
                ? t('train.execution.noPointers', undefined, 'No previous pointers were recorded on this plan.')
                : t('train.execution.loadPlanForPointers', undefined, 'Load the full release plan in Step 1 to preview previous pointers.')}
            </UITypographyText>
          )}

          {rollbackPreview && (
            <UITable<ImmutableVersionRow>
              ariaLabel={t('train.execution.colPreserved', undefined, 'Preserved version / tag')}
              columns={immutableColumns}
              dataSource={rollbackPreview.preservedVersions}
              rowKey="key"
              size="small"
              pagination={false}
              scroll={{ x: 'max-content' }}
              mobileCardRender={(record) => (
                <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border-hairline, var(--border-primary))' }}>
                  <UISpace size={6}>
                    <UITag>{t(`train.track.${record.track}`, undefined, record.track)}</UITag>
                    <UITypographyText strong>{record.target}</UITypographyText>
                  </UISpace>
                  <div style={{ marginTop: 4 }}>
                    <UITypographyText code style={{ fontSize: 12 }}>{record.version}</UITypographyText>
                  </div>
                  <UITypographyText type="secondary" style={{ fontSize: 12 }}>{record.reason}</UITypographyText>
                </div>
              )}
            />
          )}

          {receipts.length > 0 && (
            <UICard size="small" title={t('train.execution.receiptsTitle', { count: receipts.length }, `Rollback receipts (${receipts.length})`)}>
              <UISpace direction="vertical" size="small" style={{ width: '100%' }}>
                {receipts.map((receipt) => (
                  <UIKeyValueList
                    key={receipt.receiptId}
                    columns={3}
                    items={[
                      { key: 'id', label: t('train.execution.receiptId', undefined, 'Receipt ID'), value: receipt.receiptId, mono: true, copyText: receipt.receiptId },
                      { key: 'by', label: t('train.execution.receiptBy', undefined, 'Requested by'), value: receipt.requestedBy },
                      { key: 'at', label: t('train.execution.receiptAt', undefined, 'Rolled back'), value: <UITimestamp value={receipt.rolledBackAt} mode="datetime" /> },
                      { key: 'reason', label: t('train.execution.receiptReason', undefined, 'Reason'), value: receipt.reason, span: 2 },
                    ]}
                  />
                ))}
              </UISpace>
            </UICard>
          )}
        </UISpace>
      </UICard>

      <UIConfirmModal
        open={rollbackOpen}
        danger
        title={t('train.execution.rollbackModalTitle', { trainId }, `Rollback release ${trainId}?`)}
        confirmLabel={t('train.execution.rollbackModalConfirm', undefined, 'Restore pointers & save receipt')}
        loading={rollbackAction.isPending}
        disabled={!rollbackReason.trim() || !rollbackActor.trim()}
        onCancel={() => setRollbackOpen(false)}
        onConfirm={() => void rollbackAction.run()}
        description={
          <UISpace direction="vertical" size="small" style={{ width: '100%' }}>
            <UITypographyText type="secondary" style={{ fontSize: 13 }}>
              {t(
                'train.execution.rollbackModalDesc',
                undefined,
                'Previous channel pointers will be restored and an immutable audit receipt will be saved. Published versions remain intact.',
              )}
            </UITypographyText>
            <UIField label={t('train.execution.rollbackReasonLabel', undefined, 'Reason')} htmlFor="train-rollback-reason" required>
              <UIInput
                id="train-rollback-reason"
                value={rollbackReason}
                placeholder={t('train.execution.rollbackReasonPlaceholder', undefined, 'e.g. Regression detected during canary smoke check')}
                onChange={setRollbackReason}
              />
            </UIField>
            <UIField label={t('train.execution.rollbackActorLabel', undefined, 'Requested by')} htmlFor="train-rollback-actor" required>
              <UIInput
                id="train-rollback-actor"
                value={rollbackActor}
                placeholder={t('train.execution.rollbackActorPlaceholder', undefined, 'e.g. alex@company.com')}
                onChange={setRollbackActor}
              />
            </UIField>
          </UISpace>
        }
      />
    </UISpace>
  );
}
