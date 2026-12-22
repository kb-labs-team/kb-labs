/**
 * Step 5: Approval — displays sealed planSha256, changelogSha256, upgradeClass,
 * and requires explicit human confirmation bound to planSha256 before enabling `run`.
 */

import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UICard,
  UICheckbox,
  UIEmptyState,
  UIField,
  UIInput,
  UIKeyValueList,
  UISpace,
  UITag,
  UITypographyText,
  formatErrorMessage,
  formatShortSha,
  useAsyncAction,
  useMutateData,
} from '@kb-labs/sdk/studio';
import type {
  ReleaseTrainApproval,
  ReleaseTrainManifest,
  TrainChangelogResponse,
  TrainDryRunResponse,
  TrainRunRequest,
  TrainRunResponse,
} from '../../../contracts/index.js';
import {
  createBrowserApprovalBinding,
  getApprovalBlockerReason,
  isApprovalReady,
  type LiveCompatibilityState,
} from './train-logic';

export interface ApprovalStepProps {
  plan: ReleaseTrainManifest | null;
  liveCompat: LiveCompatibilityState | null;
  changelog: TrainChangelogResponse | null;
  dryRun: TrainDryRunResponse | null;
  approvedBy: string;
  onApprovedByChange: (value: string) => void;
  confirmedPlanSha256: string | null;
  onConfirmPlanSha256: (planSha256: string | null) => void;
  onRunComplete: (result: TrainRunResponse, approval: ReleaseTrainApproval) => void;
  onGoToScope: () => void;
}

export function ApprovalStep({
  plan,
  liveCompat,
  changelog,
  dryRun,
  approvedBy,
  onApprovedByChange,
  confirmedPlanSha256,
  onConfirmPlanSha256,
  onRunComplete,
  onGoToScope,
}: ApprovalStepProps) {
  const runUrl = plan ? `/v1/plugins/release/trains/${encodeURIComponent(plan.trainId)}/run` : '';
  const { mutateAsync: runTrain } = useMutateData<TrainRunRequest, TrainRunResponse>(runUrl, 'POST');

  const hasPendingOverrides = liveCompat?.hasPendingOverrides ?? false;
  const gateState = {
    plan,
    hasPendingOverrides,
    approvedBy,
    confirmedPlanSha256,
  };
  const approvalReady = isApprovalReady(gateState);
  const blockerReason = getApprovalBlockerReason(gateState);

  const runAction = useAsyncAction(
    async () => {
      if (!plan) {
        throw new Error('Create or load a release train plan first.');
      }
      if (!approvalReady) {
        throw new Error(blockerReason ?? 'Approval confirmation is required.');
      }
      const approval = await createBrowserApprovalBinding(plan, approvedBy);
      const result = await runTrain({ approval });
      return { result, approval };
    },
    {
      errorMode: 'inline',
      successMessage: ({ result }) => `Release train ${result.trainId} finished with state "${result.state}"`,
      onSuccess: ({ result, approval }) => {
        onRunComplete(result, approval);
      },
    },
  );

  if (!plan || !liveCompat) {
    return (
      <UICard>
        <UIEmptyState
          title="No release train plan loaded"
          description="Create a 4-track plan in Step 1 before reviewing approval digests."
          action={
            <UIButton variant="primary" onClick={onGoToScope}>
              Go to Scope & channel
            </UIButton>
          }
        />
      </UICard>
    );
  }

  const upgradeClass = liveCompat.compatibilityMatrix.upgradeClass;
  const isBreaking = upgradeClass === 'breaking-migration';
  const confirmed = confirmedPlanSha256 === plan.planSha256;
  const breakingCount = liveCompat.breakingChanges.filter((b) => b.breaking).length;

  return (
    <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
      {isBreaking && (
        <UIAlert
          variant="warning"
          showIcon
          message={`Breaking migration release (${breakingCount} breaking target${breakingCount === 1 ? '' : 's'})`}
          description="Verify migration hints and operator rollout instructions in the Compatibility Matrix before approving."
        />
      )}

      {hasPendingOverrides && (
        <UIAlert
          variant="error"
          showIcon
          message="Plan has un-resealed breaking-change overrides"
          description="Approval is locked until you re-seal the plan in Step 2 so planSha256 binds to the updated Compatibility Matrix."
        />
      )}

      {!dryRun && (
        <UIAlert
          variant="info"
          showIcon
          message="No rehearsal recorded in this session"
          description="Running Step 4 dry-run first is recommended to verify all 4 tracks with zero mutations."
        />
      )}

      <UICard title="Sealed release train digests">
        <UIKeyValueList
          columns={2}
          items={[
            { key: 'trainId', label: 'Train ID', value: plan.trainId, mono: true, copyText: plan.trainId },
            {
              key: 'upgradeClass',
              label: 'Upgrade class',
              value: (
                <UITag variant={isBreaking ? 'error' : 'success'}>
                  {upgradeClass}
                </UITag>
              ),
            },
            {
              key: 'channel',
              label: 'Channel',
              value: <UITag variant={plan.channel === 'canary' ? 'warning' : 'success'}>{plan.channel}</UITag>,
            },
            { key: 'version', label: 'Version', value: plan.version, mono: true },
            {
              key: 'commit',
              label: 'Commit',
              value: formatShortSha(plan.commit, 12),
              mono: true,
              copyText: plan.commit,
            },
            {
              key: 'changelogSha256',
              label: 'changelogSha256',
              value: changelog?.changelogSha256
                ? formatShortSha(changelog.changelogSha256, 16)
                : (plan.changelog.sha256 ? formatShortSha(plan.changelog.sha256, 16) : 'Not frozen yet'),
              mono: true,
              copyText: changelog?.changelogSha256 ?? plan.changelog.sha256,
            },
            {
              key: 'planSha256',
              label: 'planSha256 (approval binding)',
              value: plan.planSha256,
              mono: true,
              copyText: plan.planSha256,
              span: 2,
            },
          ]}
        />
      </UICard>

      <UICard title="Confirm approval & execute">
        <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
          {runAction.error && (
            <UIAlert variant="error" showIcon message={formatErrorMessage(runAction.error)} />
          )}

          <UIField
            label="Approved by (operator identity)"
            htmlFor="train-approved-by"
            required
            hint="Recorded in the canonical approval digest alongside planSha256, commit, channel, and versions."
          >
            <UIInput
              id="train-approved-by"
              value={approvedBy}
              placeholder="e.g. kirill@kblabs.dev"
              onChange={onApprovedByChange}
            />
          </UIField>

          <UICheckbox
            checked={confirmed}
            disabled={hasPendingOverrides}
            onChange={(checked) => onConfirmPlanSha256(checked ? plan.planSha256 : null)}
          >
            I confirm execution of release train{' '}
            <UITypographyText code style={{ fontSize: 12 }}>{plan.trainId}</UITypographyText>{' '}
            bound strictly to planSha256{' '}
            <UITypographyText code style={{ fontSize: 12 }}>
              {formatShortSha(plan.planSha256, 16)}
            </UITypographyText>
          </UICheckbox>

          {blockerReason && (
            <UITypographyText type="secondary" style={{ fontSize: 12 }}>
              {blockerReason}
            </UITypographyText>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <UIButton
              variant="primary"
              size="large"
              loading={runAction.isPending}
              disabled={!approvalReady}
              onClick={() => void runAction.run()}
            >
              Approve & Execute Release Train
            </UIButton>
          </div>
        </UISpace>
      </UICard>
    </UISpace>
  );
}
