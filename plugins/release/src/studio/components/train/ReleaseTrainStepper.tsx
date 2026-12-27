/**
 * 3-step Unified Release Train Studio UI orchestrator:
 * 1. Plan (scope & channel) → 2. Verify (dry run, tracks, changelog) →
 * 3. Approve & Ship (approval, live run, rollback)
 */

import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  UIButton,
  UISpace,
  UISteps,
  UITag,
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
  const [showExecution, setShowExecution] = React.useState(
    () => searchParams.get('trainStep') === 'execution',
  );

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
      setShowExecution(false);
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
      setShowExecution(true);
      setCurrentStep(2);
    },
    [persistTrainId, setCurrentStep],
  );

  const handleRunComplete = React.useCallback(
    (result: TrainRunResponse, approval: ReleaseTrainApproval) => {
      setLastRun(result);
      setLastApproval(approval);
      setPlan(result.manifest);
      setShowExecution(true);
      persistTrainId(result.trainId);
      void refetchStatus();
      setCurrentStep(2);
    },
    [persistTrainId, refetchStatus, setCurrentStep],
  );

  const handleRollbackComplete = React.useCallback(
    (_receipt: ReleaseTrainRollbackReceipt) => {
      void refetchStatus();
    },
    [refetchStatus],
  );

  const isStartedOrFinished =
    statusData?.state === 'running' ||
    statusData?.state === 'completed' ||
    statusData?.state === 'promoted' ||
    statusData?.state === 'failed' ||
    statusData?.state === 'rolled-back';
  const effectiveShowExecution = !plan || showExecution || isStartedOrFinished;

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
        if (!plan) {
          return (
            <ArtifactPlanStep
              plan={null}
              liveCompat={null}
              overrides={overrides}
              resealing={resealAction.isPending}
              resealError={resealAction.error ? formatErrorMessage(resealAction.error) : null}
              onToggleBreaking={handleToggleBreaking}
              onResetOverrides={handleResetOverrides}
              onResealPlan={() => void resealAction.run()}
              onGoToScope={() => setCurrentStep(0)}
            />
          );
        }
        return (
          <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
            <RehearsalStep
              plan={plan}
              dryRun={dryRun}
              hasPendingOverrides={liveCompat?.hasPendingOverrides ?? false}
              onDryRunComplete={setDryRun}
              onGoToScope={() => setCurrentStep(0)}
            />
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
            <ChangelogCompatStep
              plan={plan}
              liveCompat={liveCompat}
              overrides={overrides}
              changelog={changelog}
              onChangelogLoaded={setChangelog}
              onToggleBreaking={handleToggleBreaking}
              onGoToScope={() => setCurrentStep(0)}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <UIButton variant="primary" onClick={() => setCurrentStep(2)}>
                {t('train.verify.continueToShip', undefined, 'Continue to Approve & Ship')}
              </UIButton>
            </div>
          </UISpace>
        );
      case 2:
        if (effectiveShowExecution) {
          return (
            <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
              {plan && statusData?.state === 'planned' && (
                <div>
                  <UIButton
                    variant="text"
                    size="small"
                    onClick={() => setShowExecution(false)}
                  >
                    ← {t('train.ship.backToApproval', undefined, 'Back to approval summary')}
                  </UIButton>
                </div>
              )}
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
            </UISpace>
          );
        }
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
            if (nextIndex === 1 && !plan) {
              return;
            }
            if (nextIndex === 2 && !plan && !activeTrainId) {
              return;
            }
            setCurrentStep(nextIndex);
          }}
          items={TRAIN_STEPS.map((step) => ({
            title: t(`train.steps.${step.key}.title`, undefined, step.title),
            description: isNarrow
              ? t(`train.steps.${step.key}.description`, undefined, step.description)
              : undefined,
            disabled:
              step.index === 1 ? !plan : step.index === 2 ? !plan && !activeTrainId : false,
          }))}
        />
      </div>

      {renderStepContent()}
    </UISpace>
  );
}
