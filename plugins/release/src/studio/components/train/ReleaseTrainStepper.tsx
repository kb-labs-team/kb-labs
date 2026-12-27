/**
 * 6-step Unified Release Train Studio UI orchestrator:
 * 1. Scope & channel → 2. Artifact plan → 3. Changelog & Compatibility →
 * 4. Rehearsal → 5. Approval → 6. Live execution
 */

import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  UIButton,
  UISpace,
  UISteps,
  UITag,
  UITypographyText,
  useAsyncAction,
  useData,
  useMediaQuery,
  useMutateData,
  usePluginI18n,
  formatErrorMessage,
  formatShortSha,
} from '@kb-labs/sdk/studio';
import type {
  BreakingChangeOverride,
  MarketplaceCandidateInput,
  ReleaseTrainApproval,
  ReleaseTrainManifest,
  ReleaseTrainRollbackReceipt,
  TrainChangelogResponse,
  TrainDryRunResponse,
  TrainPlanRequest,
  TrainPlanResponse,
  TrainRunResponse,
  TrainStatusResponse,
  VersionsListResponse,
} from '../../../contracts/index.js';
import {
  TRAIN_STEPS,
  applyBreakingOverride,
  computeLiveCompatibility,
  readPersistedTrainId,
  resolveTrainStepIndex,
  writePersistedTrainId,
} from './train-logic';
import { ScopeChannelStep, type ScopeDraft } from './ScopeChannelStep';
import { ArtifactPlanStep } from './ArtifactPlanStep';
import { ChangelogCompatStep } from './ChangelogCompatStep';
import { RehearsalStep } from './RehearsalStep';
import { ApprovalStep } from './ApprovalStep';
import { ExecutionStep } from './ExecutionStep';

const DEFAULT_DRAFT: ScopeDraft = {
  channel: 'canary',
  version: '',
  commit: '',
  sdkVersion: '',
  previousCommit: '',
  buildNumber: '',
  marketplaceJson: '',
};

export function ReleaseTrainStepper() {
  const { t } = usePluginI18n('@kb-labs/release');
  const isNarrow = useMediaQuery('(max-width: 1024px)', false);
  const [searchParams, setSearchParams] = useSearchParams();
  const currentStep = resolveTrainStepIndex(searchParams.get('trainStep'));
  const persistedTrainId = React.useMemo(
    () => readPersistedTrainId(searchParams),
    [searchParams],
  );

  const [activeTrainId, setActiveTrainId] = React.useState(persistedTrainId);
  const [draft, setDraft] = React.useState<ScopeDraft>(DEFAULT_DRAFT);
  const [marketplaceInput, setMarketplaceInput] = React.useState<MarketplaceCandidateInput[]>([]);
  const [plan, setPlan] = React.useState<ReleaseTrainManifest | null>(null);
  const [overrides, setOverrides] = React.useState<BreakingChangeOverride[]>([]);
  const [changelog, setChangelog] = React.useState<TrainChangelogResponse | null>(null);
  const [dryRun, setDryRun] = React.useState<TrainDryRunResponse | null>(null);
  const [approvedBy, setApprovedBy] = React.useState('');
  const [confirmedPlanSha256, setConfirmedPlanSha256] = React.useState<string | null>(null);
  const [lastApproval, setLastApproval] = React.useState<ReleaseTrainApproval | null>(null);
  const [lastRun, setLastRun] = React.useState<TrainRunResponse | null>(null);

  const { data: versionsData } = useData<VersionsListResponse>('/v1/plugins/release/versions');
  const currentStableVersion = React.useMemo(
    () => versionsData?.channels?.find((c) => c.channel === 'stable')?.currentVersion,
    [versionsData?.channels],
  );

  // Restore trainId from sessionStorage into URL so deep links and refreshes stay in sync.
  React.useEffect(() => {
    const urlTrainId = searchParams.get('trainId')?.trim();
    if (!urlTrainId && activeTrainId) {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set('trainId', activeTrainId);
        return next;
      }, { replace: true });
    }
  }, [activeTrainId, searchParams, setSearchParams]);

  const setCurrentStep = React.useCallback((index: number) => {
    const clamped = Math.max(0, Math.min(TRAIN_STEPS.length - 1, index));
    const stepDef = TRAIN_STEPS[clamped];
    if (!stepDef) { return; }
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('trainStep', stepDef.key);
      return next;
    });
  }, [setSearchParams]);

  const persistTrainId = React.useCallback((trainId: string) => {
    setActiveTrainId(trainId);
    writePersistedTrainId(trainId);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (trainId) {
        next.set('trainId', trainId);
      } else {
        next.delete('trainId');
      }
      return next;
    });
  }, [setSearchParams]);

  const statusUrl = activeTrainId
    ? `/v1/plugins/release/trains/${encodeURIComponent(activeTrainId)}`
    : '';
  const {
    data: statusData,
    isLoading: statusLoading,
    error: statusError,
    refetch: refetchStatus,
  } = useData<TrainStatusResponse>(statusUrl, { enabled: Boolean(statusUrl) });

  const { mutateAsync: resealPlanRequest } = useMutateData<TrainPlanRequest, TrainPlanResponse>(
    '/v1/plugins/release/trains/plan',
    'POST',
  );

  const liveCompat = React.useMemo(
    () => (plan ? computeLiveCompatibility(plan, overrides) : null),
    [plan, overrides],
  );

  // Any breaking-change toggle immediately resets approval confirmation.
  const handleToggleBreaking = React.useCallback(
    (target: string, breaking: boolean, reason?: string, migrationHint?: string) => {
      setOverrides((prev) => applyBreakingOverride(prev, { target, breaking, reason, migrationHint }));
      setConfirmedPlanSha256(null);
      setLastApproval(null);
    },
    [],
  );

  const handleResetOverrides = React.useCallback(() => {
    setOverrides([]);
    setConfirmedPlanSha256(null);
    setLastApproval(null);
  }, []);

  const handlePlanCreated = React.useCallback(
    (newPlan: ReleaseTrainManifest, candidates: MarketplaceCandidateInput[]) => {
      setPlan(newPlan);
      setMarketplaceInput(candidates);
      setOverrides([]);
      setChangelog(null);
      setDryRun(null);
      setConfirmedPlanSha256(null);
      setLastApproval(null);
      setLastRun(null);
      persistTrainId(newPlan.trainId);
      setCurrentStep(1);
    },
    [persistTrainId, setCurrentStep],
  );

  const resealAction = useAsyncAction(
    async () => {
      if (!plan) {
        throw new Error('No release train plan to re-seal.');
      }
      const payload: TrainPlanRequest = {
        channel: plan.channel,
        version: plan.version,
        ...(plan.compatibilityMatrix.sdkVersion ? { sdkVersion: plan.compatibilityMatrix.sdkVersion } : {}),
        commit: plan.commit,
        ...(plan.previousTrainId ? { previousTrainId: plan.previousTrainId } : {}),
        ...(plan.previousCommit ? { previousCommit: plan.previousCommit } : {}),
        images: [...plan.images.images],
        nativeAssets: [...plan.native.assets],
        ...(marketplaceInput.length > 0 ? { marketplace: marketplaceInput } : {}),
        previousPointers: { ...plan.previousPointers },
        breakingChanges: overrides,
      };
      return resealPlanRequest(payload);
    },
    {
      errorMode: 'inline',
      successMessage: (updated) => `Plan re-sealed (${formatShortSha(updated.planSha256, 12)})`,
      onSuccess: (updated) => {
        setPlan(updated);
        setOverrides([]);
        setChangelog(null);
        setDryRun(null);
        setConfirmedPlanSha256(null);
        setLastApproval(null);
        persistTrainId(updated.trainId);
      },
    },
  );

  const handleLoadTrainId = React.useCallback(
    (trainId: string) => {
      persistTrainId(trainId);
      setCurrentStep(5);
    },
    [persistTrainId, setCurrentStep],
  );

  const handleRunComplete = React.useCallback(
    (result: TrainRunResponse, approval: ReleaseTrainApproval) => {
      setLastRun(result);
      setLastApproval(approval);
      setPlan(result.manifest);
      persistTrainId(result.trainId);
      void refetchStatus();
      setCurrentStep(5);
    },
    [persistTrainId, refetchStatus, setCurrentStep],
  );

  const handleRollbackComplete = React.useCallback(
    (_receipt: ReleaseTrainRollbackReceipt) => {
      void refetchStatus();
    },
    [refetchStatus],
  );

  const renderStepContent = () => {
    switch (currentStep) {
      case 0:
        return (
          <ScopeChannelStep
            draft={draft}
            onDraftChange={setDraft}
            activeTrainId={activeTrainId}
            currentPlan={plan}
            currentVersion={currentStableVersion}
            onPlanCreated={handlePlanCreated}
            onLoadTrainId={handleLoadTrainId}
          />
        );
      case 1:
        return (
          <ArtifactPlanStep
            plan={plan}
            liveCompat={liveCompat}
            overrides={overrides}
            resealing={resealAction.isPending}
            resealError={resealAction.error ? formatErrorMessage(resealAction.error) : null}
            onToggleBreaking={handleToggleBreaking}
            onResetOverrides={handleResetOverrides}
            onResealPlan={() => void resealAction.run()}
            onGoToScope={() => setCurrentStep(0)}
          />
        );
      case 2:
        return (
          <ChangelogCompatStep
            plan={plan}
            liveCompat={liveCompat}
            overrides={overrides}
            changelog={changelog}
            onChangelogLoaded={setChangelog}
            onToggleBreaking={handleToggleBreaking}
            onGoToScope={() => setCurrentStep(0)}
          />
        );
      case 3:
        return (
          <RehearsalStep
            plan={plan}
            dryRun={dryRun}
            hasPendingOverrides={liveCompat?.hasPendingOverrides ?? false}
            onDryRunComplete={setDryRun}
            onGoToScope={() => setCurrentStep(0)}
          />
        );
      case 4:
        return (
          <ApprovalStep
            plan={plan}
            liveCompat={liveCompat}
            changelog={changelog}
            dryRun={dryRun}
            approvedBy={approvedBy}
            onApprovedByChange={setApprovedBy}
            confirmedPlanSha256={confirmedPlanSha256}
            onConfirmPlanSha256={setConfirmedPlanSha256}
            onRunComplete={handleRunComplete}
            onGoToScope={() => setCurrentStep(0)}
          />
        );
      case 5:
        return (
          <ExecutionStep
            activeTrainId={activeTrainId}
            plan={plan}
            status={statusData ?? null}
            statusLoading={statusLoading}
            statusError={statusError}
            lastRun={lastRun}
            lastApproval={lastApproval}
            approvedBy={approvedBy}
            executor="github"
            onRefreshStatus={() => void refetchStatus()}
            onRunUpdated={(res) => {
              setLastRun(res);
              setPlan(res.manifest);
            }}
            onRollbackComplete={handleRollbackComplete}
            onGoToScope={() => setCurrentStep(0)}
          />
        );
      default:
        return null;
    }
  };

  return (
    <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
        }}
      >
        <UISpace wrap size={8}>
          <UITypographyText strong style={{ fontSize: 13 }}>
            {t('train.title', undefined, 'Release Train')}
          </UITypographyText>
          {activeTrainId && (
            <UITag variant="info">{activeTrainId}</UITag>
          )}
          {liveCompat && (
            <UITag variant={liveCompat.compatibilityMatrix.upgradeClass === 'breaking-migration' ? 'error' : 'success'}>
              {liveCompat.compatibilityMatrix.upgradeClass}
            </UITag>
          )}
        </UISpace>
        <UISpace size={4}>
          <UIButton
            size="small"
            variant="text"
            disabled={currentStep === 0}
            onClick={() => setCurrentStep(currentStep - 1)}
          >
            {t('stepper.back', undefined, 'Back')}
          </UIButton>
          {currentStep < TRAIN_STEPS.length - 1 && (
            <UIButton
              size="small"
              variant="link"
              disabled={currentStep === 0 && !plan}
              onClick={() => setCurrentStep(currentStep + 1)}
            >
              {t('stepper.next', undefined, 'Next')}
            </UIButton>
          )}
        </UISpace>
      </div>

      <div className="kb-rel-stepper-wrap">
        <UISteps
          size="small"
          direction={isNarrow ? 'vertical' : 'horizontal'}
          current={currentStep}
          onChange={(nextIndex) => {
            if (!plan && nextIndex > 0 && nextIndex !== 5) {
              return;
            }
            setCurrentStep(nextIndex);
          }}
          items={TRAIN_STEPS.map((step) => ({
            title: t(`train.steps.${step.key}.title`, undefined, step.title),
            description: isNarrow
              ? t(`train.steps.${step.key}.description`, undefined, step.description)
              : undefined,
            disabled: !plan && step.index > 0 && step.index !== 5,
          }))}
        />
      </div>

      {renderStepContent()}
    </UISpace>
  );
}
