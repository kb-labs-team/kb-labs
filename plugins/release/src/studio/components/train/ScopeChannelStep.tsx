/**
 * Step 1: Scope & channel — choose canary vs stable, version, commit/ref,
 * optional Marketplace candidate selection, or reconnect to an existing trainId.
 */

import * as React from 'react';
import {
  UIAccordion,
  UIAlert,
  UIButton,
  UICard,
  UIField,
  UIInput,
  UISegmented,
  UISpace,
  UITag,
  UITypographyText,
  UIInputTextArea,
  useAsyncAction,
  useMutateData,
  formatErrorMessage,
} from '@kb-labs/sdk/studio';
import type {
  MarketplaceCandidateInput,
  ReleaseTrainManifest,
  TrainChannel,
  TrainPlanRequest,
  TrainPlanResponse,
} from '../../../contracts/index.js';
import { parseMarketplaceSelectionJson, validateScopeInput } from './train-logic';

export interface ScopeDraft {
  channel: TrainChannel;
  version: string;
  commit: string;
  sdkVersion: string;
  previousCommit: string;
  buildNumber: string;
  marketplaceJson: string;
}

export interface ScopeChannelStepProps {
  draft: ScopeDraft;
  onDraftChange: (next: ScopeDraft) => void;
  activeTrainId: string;
  currentPlan: ReleaseTrainManifest | null;
  onPlanCreated: (plan: ReleaseTrainManifest, marketplaceInput: MarketplaceCandidateInput[]) => void;
  onLoadTrainId: (trainId: string) => void;
}

export function ScopeChannelStep({
  draft,
  onDraftChange,
  activeTrainId,
  currentPlan,
  onPlanCreated,
  onLoadTrainId,
}: ScopeChannelStepProps) {
  const [reconnectId, setReconnectId] = React.useState(activeTrainId);
  const [validationError, setValidationError] = React.useState<string | null>(null);

  React.useEffect(() => {
    setReconnectId(activeTrainId);
  }, [activeTrainId]);

  const { mutateAsync: createPlan } = useMutateData<TrainPlanRequest, TrainPlanResponse>(
    '/v1/plugins/release/trains/plan',
    'POST',
  );

  const marketplaceParse = React.useMemo(
    () => parseMarketplaceSelectionJson(draft.marketplaceJson),
    [draft.marketplaceJson],
  );

  const createAction = useAsyncAction(
    async () => {
      const scopeErr = validateScopeInput({
        channel: draft.channel,
        version: draft.version,
        commit: draft.commit,
      });
      if (scopeErr) {
        setValidationError(scopeErr);
        throw new Error(scopeErr);
      }
      if (marketplaceParse.error) {
        setValidationError(marketplaceParse.error);
        throw new Error(marketplaceParse.error);
      }
      setValidationError(null);

      const parsedBuildNum = draft.buildNumber.trim()
        ? Number.parseInt(draft.buildNumber.trim(), 10)
        : undefined;
      if (parsedBuildNum !== undefined && (!Number.isInteger(parsedBuildNum) || parsedBuildNum <= 0)) {
        const msg = 'Canary build number must be a positive integer.';
        setValidationError(msg);
        throw new Error(msg);
      }

      const payload: TrainPlanRequest = {
        channel: draft.channel,
        version: draft.version.trim(),
        ...(draft.sdkVersion.trim() ? { sdkVersion: draft.sdkVersion.trim() } : {}),
        ...(draft.commit.trim() ? { commit: draft.commit.trim() } : {}),
        ...(draft.previousCommit.trim() ? { previousCommit: draft.previousCommit.trim() } : {}),
        ...(parsedBuildNum !== undefined ? { buildNumber: parsedBuildNum } : {}),
        ...(marketplaceParse.candidates.length > 0 ? { marketplace: marketplaceParse.candidates } : {}),
      };

      return createPlan(payload);
    },
    {
      errorMode: 'inline',
      successMessage: (plan) => `Release train ${plan.trainId} planned (${plan.channel})`,
      onSuccess: (plan) => {
        onPlanCreated(plan, marketplaceParse.candidates);
      },
    },
  );

  const updateField = <K extends keyof ScopeDraft>(key: K, value: ScopeDraft[K]) => {
    setValidationError(null);
    onDraftChange({ ...draft, [key]: value });
  };

  const versionPlaceholder = draft.channel === 'canary' ? '1.8.0-canary.42' : '1.8.0';
  const versionHint = draft.channel === 'canary'
    ? 'Prerelease SemVer required. Never tags :latest on GHCR or npm.'
    : 'Stable SemVer only. Allows :latest tag after approval.';

  const inlineError = validationError ?? (createAction.error ? formatErrorMessage(createAction.error) : null);

  return (
    <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
      <UICard
        title="Configure release train scope"
        extra={
          currentPlan ? (
            <UITag variant={currentPlan.channel === 'canary' ? 'warning' : 'success'}>
              Active: {currentPlan.trainId}
            </UITag>
          ) : undefined
        }
      >
        <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
          {inlineError && (
            <UIAlert variant="error" showIcon message={inlineError} />
          )}

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
              gap: 16,
            }}
          >
            <UIField
              label="Channel"
              required
              hint={
                draft.channel === 'canary'
                  ? 'Prerelease verification channel (no :latest).'
                  : 'Production channel (promotes exact verified bytes).'
              }
            >
              <UISegmented
                value={draft.channel}
                onChange={(val) => updateField('channel', val as TrainChannel)}
                options={[
                  { label: 'Canary', value: 'canary' },
                  { label: 'Stable', value: 'stable' },
                ]}
              />
            </UIField>

            <UIField
              label="Target version"
              htmlFor="train-target-version"
              required
              hint={versionHint}
            >
              <UIInput
                id="train-target-version"
                value={draft.version}
                placeholder={versionPlaceholder}
                onChange={(val) => updateField('version', val)}
              />
            </UIField>

            <UIField
              label="Commit / ref SHA"
              htmlFor="train-commit-sha"
              hint="Optional 7–64 char SHA. Defaults to HEAD."
            >
              <UIInput
                id="train-commit-sha"
                value={draft.commit}
                placeholder="HEAD (auto-resolved)"
                onChange={(val) => updateField('commit', val)}
              />
            </UIField>

            <UIField
              label="SDK version"
              htmlFor="train-sdk-version"
              hint="Optional override for Compatibility Matrix sdkRange."
            >
              <UIInput
                id="train-sdk-version"
                value={draft.sdkVersion}
                placeholder="e.g. 1.8.0"
                onChange={(val) => updateField('sdkVersion', val)}
              />
            </UIField>
          </div>

          <UIAccordion
            size="small"
            items={[
              {
                key: 'advanced',
                label: 'Optional Marketplace packages & diff baseline',
                extra: marketplaceParse.candidates.length > 0 ? (
                  <UITag variant="info">{marketplaceParse.candidates.length} candidate(s)</UITag>
                ) : (
                  <UITypographyText type="secondary" style={{ fontSize: 12 }}>Optional</UITypographyText>
                ),
                children: (
                  <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                        gap: 16,
                      }}
                    >
                      <UIField
                        label="Previous commit (changelog base)"
                        htmlFor="train-previous-commit"
                        hint="Defaults to previous promoted train commit."
                      >
                        <UIInput
                          id="train-previous-commit"
                          value={draft.previousCommit}
                          placeholder="Auto from previous train"
                          onChange={(val) => updateField('previousCommit', val)}
                        />
                      </UIField>

                      <UIField
                        label="Canary build number"
                        htmlFor="train-build-number"
                        hint="Used when computing canary Marketplace prereleases."
                      >
                        <UIInput
                          id="train-build-number"
                          value={draft.buildNumber}
                          placeholder="e.g. 42"
                          onChange={(val) => updateField('buildNumber', val.replace(/\D/g, ''))}
                        />
                      </UIField>
                    </div>

                    <UIField
                      label="Marketplace candidate selection (JSON array)"
                      htmlFor="train-marketplace-json"
                      error={marketplaceParse.error ?? undefined}
                      hint="Leave empty to plan Platform, 8 GHCR Containers, and macOS Native Studio with unchanged Marketplace pins."
                    >
                      <UIInputTextArea
                        id="train-marketplace-json"
                        value={draft.marketplaceJson}
                        rows={5}
                        placeholder='[{"package":"@kb-labs/mind","kind":"plugin","baseVersion":"2.4.0","source":"registry","sha256":"...","integrity":"sha256-...","fingerprint":"fp-new"}]'
                        onChange={(e) => updateField('marketplaceJson', e.target.value)}
                      />
                    </UIField>
                  </UISpace>
                ),
              },
            ]}
          />

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <UIButton
              variant="primary"
              loading={createAction.isPending}
              onClick={() => void createAction.run()}
            >
              Build 4-track plan
            </UIButton>
          </div>
        </UISpace>
      </UICard>

      <UICard size="small" title="Reconnect to an existing train">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end' }}>
          <div style={{ flex: '1 1 280px' }}>
            <UIField
              label="Train ID"
              htmlFor="train-reconnect-id"
              hint="Stored in the URL (?trainId=...) and sessionStorage so refreshes reconnect automatically."
            >
              <UIInput
                id="train-reconnect-id"
                value={reconnectId}
                placeholder="platform-1.8.0-canary.42-abc1234"
                onChange={setReconnectId}
              />
            </UIField>
          </div>
          <UIButton
            disabled={!reconnectId.trim()}
            onClick={() => onLoadTrainId(reconnectId.trim())}
          >
            Load train status
          </UIButton>
        </div>
      </UICard>
    </UISpace>
  );
}
