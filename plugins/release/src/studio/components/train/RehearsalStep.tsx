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
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  ReleaseTrainManifest,
  TrainDryRunResponse,
} from '../../../contracts/index.js';
import { TRACK_DISPLAY_LABELS } from './train-logic';
import styles from './RehearsalStep.module.css';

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
  const { t } = usePluginI18n('@kb-labs/release');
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
      successMessage: (result) =>
        t(
          'train.rehearsal.successMsg',
          { count: result.simulatedActions.length },
          `Rehearsal finished (${result.simulatedActions.length} simulated actions, zero mutations)`,
        ),
      onSuccess: (result) => {
        onDryRunComplete(result);
      },
    },
  );

  if (!plan) {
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

  return (
    <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
      <UICard
        title={t('train.rehearsal.title', undefined, 'Safe rehearsal (dry-run)')}
        extra={
          <UIButton
            variant="primary"
            loading={dryRunAction.isPending}
            disabled={hasPendingOverrides}
            onClick={() => void dryRunAction.run()}
          >
            {dryRun
              ? t('train.rehearsal.rerun', undefined, 'Re-run rehearsal')
              : t('train.rehearsal.run', undefined, 'Run rehearsal')}
          </UIButton>
        }
      >
        <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
          {hasPendingOverrides && (
            <UIAlert
              variant="warning"
              showIcon
              message={t('train.rehearsal.pendingTitle', undefined, 'Re-seal the plan before rehearsing')}
              description={t(
                'train.rehearsal.pendingDesc',
                undefined,
                'Local breaking-change overrides differ from the sealed plan. Return to Step 2 and re-seal first.',
              )}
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
                message={t('train.rehearsal.confirmedTitle', undefined, 'Zero changes made · No credentials used')}
                description={t(
                  'train.rehearsal.confirmedDesc',
                  {
                    digest: formatShortSha(dryRun.planSha256, 12),
                    channel: dryRun.channel,
                    duration: formatDuration(dryRun.durationMs),
                  },
                  `Verified plan ${formatShortSha(dryRun.planSha256, 12)} on channel "${dryRun.channel}" in ${formatDuration(dryRun.durationMs)}.`,
                )}
              />

              <UIMetricStrip
                metrics={[
                  {
                    key: 'zeroMutations',
                    label: t('train.rehearsal.metricMutations', undefined, 'External changes'),
                    value: dryRun.zeroMutations
                      ? t('train.rehearsal.metricMutationsZero', undefined, 'None (verified)')
                      : t('train.rehearsal.metricMutationsUnexpected', undefined, 'Unexpected'),
                    tone: dryRun.zeroMutations ? 'success' : 'error',
                  },
                  {
                    key: 'credentialsUsed',
                    label: t('train.rehearsal.metricCreds', undefined, 'Credentials used'),
                    value: dryRun.credentialsUsed
                      ? t('train.rehearsal.metricCredsYes', undefined, 'Yes')
                      : t('train.rehearsal.metricCredsNone', undefined, 'None'),
                    tone: dryRun.credentialsUsed ? 'error' : 'success',
                  },
                  {
                    key: 'actions',
                    label: t('train.rehearsal.metricActions', undefined, 'Simulated actions'),
                    value: dryRun.simulatedActions.length,
                  },
                  {
                    key: 'duration',
                    label: t('train.rehearsal.metricDuration', undefined, 'Duration'),
                    value: formatDuration(dryRun.durationMs),
                  },
                ]}
              />

              <UIAccordion
                size="small"
                defaultActiveKey={dryRun.tracks.map((tItem) => tItem.track)}
                items={dryRun.tracks.map((trackResult) => ({
                  key: trackResult.track,
                  label: t(`train.track.${trackResult.track}`, undefined, TRACK_DISPLAY_LABELS[trackResult.track]),
                  extra: (
                    <UISpace size={6}>
                      {trackResult.digest && (
                        <UITypographyText code className={styles.digestText}>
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
                    <ul className={styles.actionsList}>
                      {trackResult.actions.map((action, idx) => (
                        <li key={`${trackResult.track}-${idx}`} className={styles.actionItem}>
                          <UITypographyText code className={styles.actionCode}>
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
              title={t('train.rehearsal.emptyTitle', undefined, 'Ready to rehearse all tracks')}
              description={t(
                'train.rehearsal.emptyDesc',
                undefined,
                'Checks core packages, containers, native assets, and extensions without pushing images, publishing packages, or touching live channels.',
              )}
            />
          )}
        </UISpace>
      </UICard>
    </UISpace>
  );
}
