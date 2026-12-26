/**
 * Step 1: Scope & channel — human-first release setup with smart SemVer
 * suggestions, neutral non-KB-Labs copy, and collapsed advanced options.
 */

import * as React from 'react';
import {
  UIAccordion,
  UIAlert,
  UIButton,
  UICard,
  UIField,
  UIInput,
  UIInputTextArea,
  UISegmented,
  UISpace,
  UITag,
  UITypographyText,
  formatErrorMessage,
  useAsyncAction,
  useMutateData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  MarketplaceCandidateInput,
  ReleaseTrainManifest,
  TrainChannel,
  TrainPlanRequest,
  TrainPlanResponse,
} from '../../../contracts/index.js';
import {
  parseMarketplaceSelectionJson,
  suggestNextVersions,
  validateScopeInput,
} from './train-logic';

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
  currentVersion?: string;
  onPlanCreated: (plan: ReleaseTrainManifest, marketplaceInput: MarketplaceCandidateInput[]) => void;
  onLoadTrainId: (trainId: string) => void;
}

export function ScopeChannelStep({
  draft,
  onDraftChange,
  activeTrainId,
  currentPlan,
  currentVersion,
  onPlanCreated,
  onLoadTrainId,
}: ScopeChannelStepProps) {
  const { t } = usePluginI18n('@kb-labs/release');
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

  const suggestions = React.useMemo(
    () => suggestNextVersions(currentVersion, draft.channel),
    [currentVersion, draft.channel],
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
        const msg = t(
          'train.scope.buildNumberError',
          undefined,
          'Canary build number must be a positive integer.',
        );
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
      successMessage: (plan) =>
        t(
          'train.scope.planSuccess',
          { trainId: plan.trainId, channel: plan.channel },
          `Release plan ${plan.trainId} created (${plan.channel})`,
        ),
      onSuccess: (plan) => {
        onPlanCreated(plan, marketplaceParse.candidates);
      },
    },
  );

  const updateField = <K extends keyof ScopeDraft>(key: K, value: ScopeDraft[K]) => {
    setValidationError(null);
    onDraftChange({ ...draft, [key]: value });
  };

  const versionPlaceholder = draft.channel === 'canary'
    ? t('train.scope.versionPlaceholderCanary', undefined, '1.2.0-canary.1')
    : t('train.scope.versionPlaceholderStable', undefined, '1.2.0');
  const versionHint = draft.channel === 'canary'
    ? t('train.scope.versionHintCanary', undefined, 'Use a SemVer prerelease version (for example, 1.2.0-canary.1).')
    : t('train.scope.versionHintStable', undefined, 'Use a stable SemVer version (for example, 1.2.0).');

  const inlineError = validationError ?? (createAction.error ? formatErrorMessage(createAction.error) : null);

  return (
    <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
      <UICard
        title={t('train.scope.cardTitle', undefined, 'Plan a new release')}
        extra={
          currentPlan ? (
            <UITag variant={currentPlan.channel === 'canary' ? 'warning' : 'success'}>
              {t('train.scope.activeTag', { trainId: currentPlan.trainId }, `Active: ${currentPlan.trainId}`)}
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
              gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
              gap: 16,
            }}
          >
            <UIField
              label={t('train.scope.channelLabel', undefined, 'Channel')}
              required
              hint={
                draft.channel === 'canary'
                  ? t('train.scope.channelHintCanary', undefined, 'Prerelease verification channel (never moves latest).')
                  : t('train.scope.channelHintStable', undefined, 'Production channel (promotes verified artifacts).')
              }
            >
              <UISegmented
                value={draft.channel}
                onChange={(val) => updateField('channel', val as TrainChannel)}
                options={[
                  { label: t('versions.channel.canary', undefined, 'Canary'), value: 'canary' },
                  { label: t('versions.channel.stable', undefined, 'Stable'), value: 'stable' },
                ]}
              />
            </UIField>

            <UIField
              label={t('train.scope.versionLabel', undefined, 'Target version')}
              htmlFor="train-target-version"
              required
              hint={versionHint}
            >
              <UISpace direction="vertical" size={6} style={{ width: '100%' }}>
                <UIInput
                  id="train-target-version"
                  value={draft.version}
                  placeholder={versionPlaceholder}
                  onChange={(val) => updateField('version', val)}
                />
                {suggestions.length > 0 && (
                  <UISpace size={6} wrap>
                    <UITypographyText type="secondary" style={{ fontSize: 12 }}>
                      {t('train.scope.suggestionsLabel', undefined, 'Suggested:')}
                    </UITypographyText>
                    {suggestions.map((suggestion) => (
                      <UIButton
                        key={`${suggestion.kind}:${suggestion.version}`}
                        size="small"
                        onClick={() => updateField('version', suggestion.version)}
                      >
                        {suggestion.label}: {suggestion.version}
                      </UIButton>
                    ))}
                  </UISpace>
                )}
              </UISpace>
            </UIField>
          </div>

          <UIAccordion
            size="small"
            items={[
              {
                key: 'advanced',
                label: t('train.scope.advancedTitle', undefined, 'Advanced options'),
                extra: marketplaceParse.candidates.length > 0 ? (
                  <UITag variant="info">
                    {t(
                      'train.scope.advancedCount',
                      { count: marketplaceParse.candidates.length },
                      `${marketplaceParse.candidates.length} extension(s)`,
                    )}
                  </UITag>
                ) : (
                  <UITypographyText type="secondary" style={{ fontSize: 12 }}>
                    {t('train.scope.advancedOptional', undefined, 'Optional')}
                  </UITypographyText>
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
                        label={t('train.scope.commitLabel', undefined, 'Commit / ref SHA')}
                        htmlFor="train-commit-sha"
                        hint={t('train.scope.commitHint', undefined, 'Optional 7–64 character SHA. Defaults to HEAD.')}
                      >
                        <UIInput
                          id="train-commit-sha"
                          value={draft.commit}
                          placeholder={t('train.scope.commitPlaceholder', undefined, 'HEAD (auto-resolved)')}
                          onChange={(val) => updateField('commit', val)}
                        />
                      </UIField>

                      <UIField
                        label={t('train.scope.sdkLabel', undefined, 'SDK version')}
                        htmlFor="train-sdk-version"
                        hint={t('train.scope.sdkHint', undefined, 'Optional override for compatibility range checks.')}
                      >
                        <UIInput
                          id="train-sdk-version"
                          value={draft.sdkVersion}
                          placeholder={t('train.scope.sdkPlaceholder', undefined, 'e.g. 1.0.0')}
                          onChange={(val) => updateField('sdkVersion', val)}
                        />
                      </UIField>

                      <UIField
                        label={t('train.scope.previousCommitLabel', undefined, 'Baseline commit for changelog')}
                        htmlFor="train-previous-commit"
                        hint={t('train.scope.previousCommitHint', undefined, 'Defaults to the previous promoted release commit.')}
                      >
                        <UIInput
                          id="train-previous-commit"
                          value={draft.previousCommit}
                          placeholder={t('train.scope.previousCommitPlaceholder', undefined, 'Auto from previous release')}
                          onChange={(val) => updateField('previousCommit', val)}
                        />
                      </UIField>

                      <UIField
                        label={t('train.scope.buildNumberLabel', undefined, 'Canary build number')}
                        htmlFor="train-build-number"
                        hint={t('train.scope.buildNumberHint', undefined, 'Optional sequence number for prerelease extensions.')}
                      >
                        <UIInput
                          id="train-build-number"
                          value={draft.buildNumber}
                          placeholder={t('train.scope.buildNumberPlaceholder', undefined, 'e.g. 42')}
                          onChange={(val) => updateField('buildNumber', val.replace(/\D/g, ''))}
                        />
                      </UIField>
                    </div>

                    <UIField
                      label={t('train.scope.extensionsLabel', undefined, 'Extension candidates (JSON array)')}
                      htmlFor="train-marketplace-json"
                      error={marketplaceParse.error ?? undefined}
                      hint={t(
                        'train.scope.extensionsHint',
                        undefined,
                        'Leave empty to release core packages, containers, and native assets with unchanged extension pins.',
                      )}
                    >
                      <UIInputTextArea
                        id="train-marketplace-json"
                        value={draft.marketplaceJson}
                        rows={5}
                        placeholder={t(
                          'train.scope.extensionsPlaceholder',
                          undefined,
                          '[{"package":"@acme/extension","kind":"plugin","baseVersion":"1.0.0","source":"registry","sha256":"...","integrity":"sha512-...","fingerprint":"fp-new"}]',
                        )}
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
              {t('train.scope.createPlan', undefined, 'Create release plan')}
            </UIButton>
          </div>
        </UISpace>
      </UICard>

      <UIAccordion
        size="small"
        defaultActiveKey={activeTrainId ? ['reconnect'] : []}
        items={[
          {
            key: 'reconnect',
            label: t('train.scope.reconnectTitle', undefined, 'Resume an existing release'),
            children: (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end' }}>
                <div style={{ flex: '1 1 280px' }}>
                  <UIField
                    label={t('train.scope.reconnectLabel', undefined, 'Release ID')}
                    htmlFor="train-reconnect-id"
                    hint={t(
                      'train.scope.reconnectHint',
                      undefined,
                      'Saved in the URL (?trainId=...) so page refreshes reconnect automatically.',
                    )}
                  >
                    <UIInput
                      id="train-reconnect-id"
                      value={reconnectId}
                      placeholder={t('train.scope.reconnectPlaceholder', undefined, 'release-1.2.0-abc1234')}
                      onChange={setReconnectId}
                    />
                  </UIField>
                </div>
                <UIButton
                  disabled={!reconnectId.trim()}
                  onClick={() => onLoadTrainId(reconnectId.trim())}
                >
                  {t('train.scope.reconnectAction', undefined, 'Load status')}
                </UIButton>
              </div>
            ),
          },
        ]}
      />
    </UISpace>
  );
}
