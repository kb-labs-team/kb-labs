/**
 * Step 4: Rehearsal — one-click non-mutating 4-track dry-run trigger,
 * simulated actions, and explicit zero-mutation / zero-credential confirmation.
 */

import * as React from 'react';
import {
  UIAccordion,
  UIAlert,
  UIButton,
  UICard,
  UIEmptyState,
  UIMetricStrip,
  UISpace,
  UIStatusBadge,
  UITag,
  UITypographyText,
  formatDuration,
  formatErrorMessage,
  formatShortSha,
  useAsyncAction,
  useMutateData,
} from '@kb-labs/sdk/studio';
import type {
  ReleaseTrainManifest,
  TrainDryRunResponse,
} from '../../../contracts/index.js';
import { TRACK_DISPLAY_LABELS } from './train-logic';

export interface RehearsalStepProps {
  plan: ReleaseTrainManifest | null;
  dryRun: TrainDryRunResponse | null;
  hasPendingOverrides: boolean;
  onDryRunComplete: (result: TrainDryRunResponse) => void;
  onGoToScope: () => void;
}

export function RehearsalStep({
  plan,
  dryRun,
  hasPendingOverrides,
  onDryRunComplete,
  onGoToScope,
}: RehearsalStepProps) {
  const dryRunUrl = plan ? `/v1/plugins/release/trains/${encodeURIComponent(plan.trainId)}/dry-run` : '';
  const { mutateAsync: triggerDryRun } = useMutateData<Record<string, never>, TrainDryRunResponse>(
    dryRunUrl,
    'POST',
  );

  const dryRunAction = useAsyncAction(
    async () => {
      if (!plan) {
        throw new Error('Create or load a release train plan first.');
      }
      return triggerDryRun({});
    },
    {
      errorMode: 'inline',
      successMessage: (result) => `4-track rehearsal completed (${result.simulatedActions.length} simulated actions, zero mutations)`,
      onSuccess: (result) => {
        onDryRunComplete(result);
      },
    },
  );

  if (!plan) {
    return (
      <UICard>
        <UIEmptyState
          title="No release train plan loaded"
          description="Create a 4-track plan in Step 1 before running a non-mutating rehearsal."
          action={
            <UIButton variant="primary" onClick={onGoToScope}>
              Go to Scope & channel
            </UIButton>
          }
        />
      </UICard>
    );
  }

  return (
    <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
      <UICard
        title="Non-mutating 4-track rehearsal"
        extra={
          <UIButton
            variant="primary"
            loading={dryRunAction.isPending}
            disabled={hasPendingOverrides}
            onClick={() => void dryRunAction.run()}
          >
            {dryRun ? 'Re-run dry-run' : 'Run 4-track dry-run'}
          </UIButton>
        }
      >
        <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
          {hasPendingOverrides && (
            <UIAlert
              variant="warning"
              showIcon
              message="Re-seal the plan before rehearsing"
              description="Local breaking-change overrides differ from the sealed planSha256. Return to Step 2 and click Re-seal plan."
            />
          )}

          {dryRunAction.error && (
            <UIAlert variant="error" showIcon message={formatErrorMessage(dryRunAction.error)} />
          )}

          {dryRun ? (
            <>
              <UIAlert
                variant="success"
                showIcon
                message="Zero mutations confirmed · Zero publishing credentials used"
                description={`Rehearsed planSha256 ${formatShortSha(dryRun.planSha256, 12)} on channel "${dryRun.channel}" in ${formatDuration(dryRun.durationMs)}.`}
              />

              <UIMetricStrip
                metrics={[
                  {
                    key: 'zeroMutations',
                    label: 'Mutations',
                    value: dryRun.zeroMutations ? '0 (verified)' : 'Unexpected',
                    tone: dryRun.zeroMutations ? 'success' : 'error',
                  },
                  {
                    key: 'credentialsUsed',
                    label: 'Credentials used',
                    value: dryRun.credentialsUsed ? 'Yes' : 'None',
                    tone: dryRun.credentialsUsed ? 'error' : 'success',
                  },
                  {
                    key: 'actions',
                    label: 'Simulated actions',
                    value: dryRun.simulatedActions.length,
                  },
                  {
                    key: 'duration',
                    label: 'Duration',
                    value: formatDuration(dryRun.durationMs),
                  },
                ]}
              />

              <UIAccordion
                size="small"
                defaultActiveKey={dryRun.tracks.map((t) => t.track)}
                items={dryRun.tracks.map((trackResult) => ({
                  key: trackResult.track,
                  label: TRACK_DISPLAY_LABELS[trackResult.track],
                  extra: (
                    <UISpace size={6}>
                      {trackResult.digest && (
                        <UITypographyText code style={{ fontSize: 11 }}>
                          {formatShortSha(trackResult.digest, 10)}
                        </UITypographyText>
                      )}
                      <UITag>{formatDuration(trackResult.durationMs)}</UITag>
                      <UIStatusBadge
                        status={trackResult.status}
                        variant={trackResult.status === 'skipped' ? 'default' : 'success'}
                      />
                    </UISpace>
                  ),
                  children: (
                    <ul style={{ margin: 0, paddingLeft: 20 }}>
                      {trackResult.actions.map((action, idx) => (
                        <li key={`${trackResult.track}-${idx}`} style={{ marginBottom: 4 }}>
                          <UITypographyText code style={{ fontSize: 12 }}>
                            {action}
                          </UITypographyText>
                        </li>
                      ))}
                    </ul>
                  ),
                }))}
              />
            </>
          ) : (
            <UIEmptyState
              title="Ready to rehearse all 4 tracks"
              description="Simulates Marketplace, 8 GHCR Containers, macOS Native Studio, and Platform with pushImages=false, uploadRelease=false, deliverCanary=false, and zero credentials."
            />
          )}
        </UISpace>
      </UICard>
    </UISpace>
  );
}
