/**
 * Step 5: Approval — human decision summary, CI vs simulation execution mode,
 * operator confirmation, and collapsed Tier 4 verification digests.
 */

import * as React from 'react';
import {
  UIAccordion,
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
  usePluginI18n,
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
import styles from './ApprovalStep.module.css';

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
  const { t } = usePluginI18n('@kb-labs/release');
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
        throw new Error('Create or load a release plan first.');
      }
      if (!approvalReady) {
        throw new Error(blockerReason ?? 'Approval confirmation is required.');
      }
      const approval = await createBrowserApprovalBinding(plan, approvedBy);
      const result = await runTrain({ approval, executor: 'github' });
      return { result, approval };
    },
    {
      errorMode: 'inline',
      successMessage: ({ result }) =>
        t(
          'train.approval.successMsg',
          { trainId: result.trainId, state: result.state },
          `Release ${result.trainId} finished with state "${result.state}"`,
        ),
      onSuccess: ({ result, approval }) => {
        onRunComplete(result, approval);
      },
    },
  );

  if (!plan || !liveCompat) {
    return (
      <UICard>
        <UIEmptyState
          title={t('train.empty.noPlanTitle', undefined, 'No release plan loaded')}
          description={t('train.empty.noPlanDesc', undefined, 'Choose a channel and target version in Step 1 to generate a release plan.')}
          action={
            <UIButton variant="primary" onClick={onGoToScope}>
              {t('train.empty.goToScope', undefined, 'Go to Scope & channel')}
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
  const notesDigest = changelog?.changelogSha256 ?? plan.changelog.sha256;

  return (
    <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
      {isBreaking && (
        <UIAlert
          variant="warning"
          showIcon
          message={t(
            'train.approval.breakingTitle',
            { count: breakingCount },
            `Breaking migration release (${breakingCount} breaking target(s))`,
          )}
          description={t(
            'train.approval.breakingDesc',
            undefined,
            'Review migration hints and operator steps in the Compatibility matrix before approving.',
          )}
        />
      )}

      {hasPendingOverrides && (
        <UIAlert
          variant="error"
          showIcon
          message={t('train.approval.pendingTitle', undefined, 'Un-resealed compatibility overrides')}
          description={t(
            'train.approval.pendingDesc',
            undefined,
            'Approval is locked until you re-seal the plan in Step 2 so the digest reflects your changes.',
          )}
        />
      )}

      {!dryRun && (
        <UIAlert
          variant="info"
          showIcon
          message={t('train.approval.noRehearsalTitle', undefined, 'No rehearsal recorded in this session')}
          description={t(
            'train.approval.noRehearsalDesc',
            undefined,
            'Running Step 4 rehearsal first is recommended to verify every track safely.',
          )}
        />
      )}

      <UICard title={t('train.approval.summaryTitle', undefined, 'Release summary')}>
        <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
          <UIKeyValueList
            columns={2}
            items={[
              {
                key: 'channel',
                label: t('train.plan.metricChannel', undefined, 'Channel'),
                value: <UITag variant={plan.channel === 'canary' ? 'warning' : 'success'}>{plan.channel}</UITag>,
              },
              { key: 'version', label: t('train.scope.versionLabel', undefined, 'Target version'), value: plan.version, mono: true },
              {
                key: 'upgradeClass',
                label: t('train.plan.metricCompat', undefined, 'Compatibility'),
                value: (
                  <UITag variant={isBreaking ? 'error' : 'success'}>
                    {isBreaking
                      ? t('approval.compat.breaking', undefined, 'Breaking changes')
                      : t('approval.compat.compatible', undefined, 'Compatible update')}
                  </UITag>
                ),
              },
              {
                key: 'commit',
                label: t('overview.commit', undefined, 'Commit'),
                value: formatShortSha(plan.commit, 12),
                mono: true,
                copyText: plan.commit,
              },
            ]}
          />

          <UIAccordion
            ghost
            size="small"
            items={[
              {
                key: 'digests',
                label: t('train.approval.digestsTitle', undefined, 'Verification digests (audit trail)'),
                children: (
                  <UIKeyValueList
                    columns={1}
                    items={[
                      { key: 'trainId', label: t('train.scope.reconnectLabel', undefined, 'Release ID'), value: plan.trainId, mono: true, copyText: plan.trainId },
                      {
                        key: 'planSha256',
                        label: 'planSha256',
                        value: plan.planSha256,
                        mono: true,
                        copyText: plan.planSha256,
                      },
                      {
                        key: 'changelogSha256',
                        label: 'changelogSha256',
                        value: notesDigest ?? '—',
                        mono: true,
                        ...(notesDigest ? { copyText: notesDigest } : {}),
                      },
                    ]}
                  />
                ),
              },
            ]}
          />
        </UISpace>
      </UICard>

      <UICard title={t('train.approval.confirmCardTitle', undefined, 'Approve & run')}>
        <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
          {runAction.error && (
            <UIAlert variant="error" showIcon message={formatErrorMessage(runAction.error)} />
          )}

          <UIField
            label={t('train.approval.approvedByLabel', undefined, 'Approved by')}
            htmlFor="train-approved-by"
            required
            hint={t('train.approval.approvedByHint', undefined, 'Recorded in the audit trail alongside the sealed plan digest.')}
          >
            <UIInput
              id="train-approved-by"
              value={approvedBy}
              placeholder={t('train.approval.approvedByPlaceholder', undefined, 'e.g. alex@company.com')}
              onChange={onApprovedByChange}
            />
          </UIField>

          <UICheckbox
            checked={confirmed}
            disabled={hasPendingOverrides}
            onChange={(checked) => onConfirmPlanSha256(checked ? plan.planSha256 : null)}
          >
            {t(
              'train.approval.confirmText',
              { trainId: plan.trainId, digest: formatShortSha(plan.planSha256, 12) },
              `I approve executing ${plan.trainId} (plan digest ${formatShortSha(plan.planSha256, 12)})`,
            )}
          </UICheckbox>

          {blockerReason && (
            <UITypographyText type="secondary" className={styles.blockerText}>
              {blockerReason}
            </UITypographyText>
          )}

          <div className={styles.actions}>
            <UIButton
              variant="primary"
              size="large"
              loading={runAction.isPending}
              disabled={!approvalReady}
              onClick={() => void runAction.run()}
            >
              {t('train.approval.submitGithub', undefined, 'Approve & start CI release')}
            </UIButton>
          </div>
        </UISpace>
      </UICard>
    </UISpace>
  );
}
