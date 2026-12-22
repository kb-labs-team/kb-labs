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
  onRefreshStatus,
  onRunUpdated,
  onRollbackComplete,
  onGoToScope,
}: ExecutionStepProps) {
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
      return resumeTrain({ approval });
    },
    {
      errorMode: 'inline',
      successMessage: (res) => `Resumed train ${res.trainId}: state "${res.state}"`,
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
      successMessage: (receipt) => `Rollback receipt ${receipt.receiptId} recorded`,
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
          title="No active release train"
          description="Create or reconnect to a release train in Step 1 to track live execution."
          action={
            <UIButton variant="primary" onClick={onGoToScope}>
              Go to Scope & channel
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
  const canResume = effectiveState === 'failed';
  const failedTrack = trackRows.find((t) => t.status === 'failed');

  const trackColumns: UITableColumn<typeof trackRows[number]>[] = [
    {
      key: 'track',
      title: 'Track',
      dataIndex: 'track',
      width: 190,
      render: (track: keyof typeof TRACK_DISPLAY_LABELS) => (
        <UITypographyText strong>{TRACK_DISPLAY_LABELS[track] ?? track}</UITypographyText>
      ),
    },
    {
      key: 'status',
      title: 'Status',
      dataIndex: 'status',
      width: 130,
      render: (s: string) => (
        <UIStatusBadge status={s} variant={TRACK_STATUS_VARIANT[s] ?? 'default'} />
      ),
    },
    {
      key: 'summary',
      title: 'Summary',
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
      title: 'Digest',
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
      title: 'Pointer',
      dataIndex: 'pointer',
      render: (val: string) => <UITypographyText code style={{ fontSize: 12 }}>{val}</UITypographyText>,
    },
    {
      key: 'currentVersion',
      title: 'Current train',
      dataIndex: 'currentVersion',
      render: (val: string) => <UITag variant="info">{val}</UITag>,
    },
    {
      key: 'restoreTo',
      title: 'Will restore to',
      dataIndex: 'restoreTo',
      render: (val: string) => <UITag variant="success">{val}</UITag>,
    },
  ];

  const immutableColumns: UITableColumn<ImmutableVersionRow>[] = [
    {
      key: 'target',
      title: 'Target',
      dataIndex: 'target',
      width: 220,
      render: (val: string, record) => (
        <UISpace size={6}>
          <UITag>{record.track}</UITag>
          <UITypographyText strong style={{ fontSize: 12 }}>{val}</UITypographyText>
        </UISpace>
      ),
    },
    {
      key: 'version',
      title: 'Preserved version / tag',
      dataIndex: 'version',
      width: 200,
      render: (val: string) => <UITypographyText code style={{ fontSize: 12 }}>{val}</UITypographyText>,
    },
    {
      key: 'reason',
      title: 'Policy',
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
          message={`Unable to refresh train status: ${formatErrorMessage(statusError)}`}
          action={<UIButton size="small" onClick={onRefreshStatus}>Retry</UIButton>}
        />
      ) : null}

      <UIMetricStrip
        metrics={[
          {
            key: 'state',
            label: 'Train state',
            value: effectiveState,
            tone: effectiveState === 'promoted' ? 'success' : effectiveState === 'failed' ? 'error' : 'warning',
          },
          {
            key: 'channel',
            label: 'Channel',
            value: status?.channel ?? plan?.channel ?? '—',
          },
          {
            key: 'upgradeClass',
            label: 'Upgrade class',
            value: status?.upgradeClass ?? plan?.compatibilityMatrix.upgradeClass ?? '—',
            tone: (status?.upgradeClass ?? plan?.compatibilityMatrix.upgradeClass) === 'breaking-migration'
              ? 'error'
              : 'success',
          },
          {
            key: 'marketplace',
            label: 'Marketplace (publish / reused)',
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
            <span>4-track execution status</span>
            <UITypographyText code style={{ fontSize: 12 }}>{trainId}</UITypographyText>
          </UISpace>
        }
        extra={
          <UISpace wrap>
            <UIButton size="small" onClick={onRefreshStatus}>
              Refresh status
            </UIButton>
            {canResume && (
              <UIButton
                size="small"
                variant="primary"
                loading={resumeAction.isPending}
                onClick={() => void resumeAction.run()}
              >
                Resume from checkpoint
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
              message={failedTrack ? `Track "${failedTrack.track}" failed` : 'Release train failed'}
              description={failedTrack?.error ?? lastRun?.error ?? 'Inspect the checkpoint and resume once resolved.'}
            />
          )}

          {resumeAction.error && (
            <UIAlert variant="error" showIcon message={formatErrorMessage(resumeAction.error)} />
          )}

          {status?.updatedAt && (
            <UITypographyText type="secondary" style={{ fontSize: 12 }}>
              Last updated <UITimestamp value={status.updatedAt} mode="relative" />
            </UITypographyText>
          )}

          <UITable
            ariaLabel="4-track execution progress"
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
                  <UITypographyText strong>{TRACK_DISPLAY_LABELS[record.track] ?? record.track}</UITypographyText>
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
        title="Rollback preview"
        extra={
          <UIButton
            danger
            size="small"
            disabled={!plan}
            onClick={() => setRollbackOpen(true)}
          >
            Rollback pointers
          </UIButton>
        }
      >
        <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
          <UIAlert
            variant="info"
            showIcon
            message="Immutable versions are always preserved"
            description="Rollback restores previous channel pointers and writes an audit receipt without unpublishing or deleting immutable versions."
          />

          {rollbackAction.error && (
            <UIAlert variant="error" showIcon message={formatErrorMessage(rollbackAction.error)} />
          )}

          {rollbackPreview && rollbackPreview.pointers.length > 0 ? (
            <UITable<RollbackPointerPreviewRow>
              ariaLabel="Previous pointers to restore on rollback"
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
                ? 'No previous pointers were recorded on this plan.'
                : 'Load the full train plan in Step 1 to preview previous pointers.'}
            </UITypographyText>
          )}

          {rollbackPreview && (
            <UITable<ImmutableVersionRow>
              ariaLabel="Immutable versions preserved on rollback"
              columns={immutableColumns}
              dataSource={rollbackPreview.preservedVersions}
              rowKey="key"
              size="small"
              pagination={false}
              scroll={{ x: 'max-content' }}
              mobileCardRender={(record) => (
                <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border-hairline, var(--border-primary))' }}>
                  <UISpace size={6}>
                    <UITag>{record.track}</UITag>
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
            <UICard size="small" title={`Recorded rollback receipts (${receipts.length})`}>
              <UISpace direction="vertical" size="small" style={{ width: '100%' }}>
                {receipts.map((receipt) => (
                  <UIKeyValueList
                    key={receipt.receiptId}
                    columns={3}
                    items={[
                      { key: 'id', label: 'Receipt ID', value: receipt.receiptId, mono: true, copyText: receipt.receiptId },
                      { key: 'by', label: 'Requested by', value: receipt.requestedBy },
                      { key: 'at', label: 'Rolled back', value: <UITimestamp value={receipt.rolledBackAt} mode="datetime" /> },
                      { key: 'reason', label: 'Reason', value: receipt.reason, span: 2 },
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
        title={`Rollback release train ${trainId}?`}
        confirmLabel="Record rollback & restore pointers"
        loading={rollbackAction.isPending}
        disabled={!rollbackReason.trim() || !rollbackActor.trim()}
        onCancel={() => setRollbackOpen(false)}
        onConfirm={() => void rollbackAction.run()}
        description={
          <UISpace direction="vertical" size="small" style={{ width: '100%' }}>
            <UITypographyText type="secondary" style={{ fontSize: 13 }}>
              Previous channel pointers will be restored and an immutable rollback receipt will be saved. Published versions remain intact.
            </UITypographyText>
            <UIField label="Reason" htmlFor="train-rollback-reason" required>
              <UIInput
                id="train-rollback-reason"
                value={rollbackReason}
                placeholder="e.g. Regression detected in canary smoke test"
                onChange={setRollbackReason}
              />
            </UIField>
            <UIField label="Requested by" htmlFor="train-rollback-actor" required>
              <UIInput
                id="train-rollback-actor"
                value={rollbackActor}
                placeholder="e.g. kirill@kblabs.dev"
                onChange={setRollbackActor}
              />
            </UIField>
          </UISpace>
        }
      />
    </UISpace>
  );
}
