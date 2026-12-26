/**
 * Step 3: Changelog & Compatibility — auto-generated Markdown changelog preview,
 * frozen changelogSha256, and live Compatibility Matrix table.
 */

import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UICard,
  UICheckbox,
  UICodeBlock,
  UIEmptyState,
  UIKeyValueList,
  UIMarkdownViewer,
  UISegmented,
  UISkeleton,
  UISpace,
  UITag,
  UITypographyText,
  formatErrorMessage,
  formatShortSha,
  useData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  BreakingChangeOverride,
  ReleaseTrainManifest,
  TrainChangelogResponse,
} from '../../../contracts/index.js';
import { CompatibilityMatrixTable } from './CompatibilityMatrixTable';
import { buildChangelogQueryString, type LiveCompatibilityState } from './train-logic';

type ChangelogViewMode = 'markdown' | 'json';

export interface ChangelogCompatStepProps {
  plan: ReleaseTrainManifest | null;
  liveCompat: LiveCompatibilityState | null;
  overrides: readonly BreakingChangeOverride[];
  changelog: TrainChangelogResponse | null;
  onChangelogLoaded: (changelog: TrainChangelogResponse) => void;
  onToggleBreaking: (target: string, breaking: boolean, reason?: string, migrationHint?: string) => void;
  onGoToScope: () => void;
}

export function ChangelogCompatStep({
  plan,
  liveCompat,
  overrides,
  changelog,
  onChangelogLoaded,
  onToggleBreaking,
  onGoToScope,
}: ChangelogCompatStepProps) {
  const { t } = usePluginI18n('@kb-labs/release');
  const [viewMode, setViewMode] = React.useState<ChangelogViewMode>('markdown');
  const [locale, setLocale] = React.useState<'en' | 'ru'>('en');
  const [useLlm, setUseLlm] = React.useState(false);

  const changelogUrl = React.useMemo(() => {
    if (!plan) {
      return '';
    }
    const qs = buildChangelogQueryString({ overrides, locale, useLlm });
    return `/v1/plugins/release/trains/${encodeURIComponent(plan.trainId)}/changelog${qs}`;
  }, [plan, overrides, locale, useLlm]);

  const {
    data: fetchedChangelog,
    isLoading,
    isFetching,
    error: fetchError,
    refetch,
  } = useData<TrainChangelogResponse>(changelogUrl, {
    enabled: Boolean(plan),
  });

  React.useEffect(() => {
    if (fetchedChangelog) {
      onChangelogLoaded(fetchedChangelog);
    }
  }, [fetchedChangelog, onChangelogLoaded]);

  const activeChangelog = fetchedChangelog ?? changelog;
  const generating = isLoading || isFetching;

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

  const effectiveMatrix = liveCompat.hasPendingOverrides
    ? liveCompat.compatibilityMatrix
    : (activeChangelog?.compatibilityMatrix ?? liveCompat.compatibilityMatrix);
  const effectiveBreaking = liveCompat.hasPendingOverrides
    ? liveCompat.breakingChanges
    : (activeChangelog?.breakingChanges ?? liveCompat.breakingChanges);

  return (
    <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
      <UICard
        title={
          <UISpace wrap size={8}>
            <span>{t('train.changelog.title', undefined, 'Release notes & changelog')}</span>
            {activeChangelog?.changelogSha256 && (
              <UITag variant="success">{t('train.changelog.frozen', undefined, 'Frozen')}</UITag>
            )}
            {activeChangelog?.usedLlm && <UITag variant="info">{t('train.changelog.llm', undefined, 'AI enhanced')}</UITag>}
          </UISpace>
        }
        extra={
          <UISpace wrap>
            <UISegmented
              size="small"
              value={locale}
              onChange={(val) => setLocale(val as 'en' | 'ru')}
              options={[
                { label: 'EN', value: 'en' },
                { label: 'RU', value: 'ru' },
              ]}
            />
            <UICheckbox checked={useLlm} onChange={setUseLlm}>
              {t('train.changelog.useAi', undefined, 'Use AI')}
            </UICheckbox>
            <UIButton
              size="small"
              variant="primary"
              loading={generating}
              onClick={() => void refetch()}
            >
              {activeChangelog
                ? t('train.changelog.regenerate', undefined, 'Regenerate')
                : t('train.changelog.generate', undefined, 'Generate notes')}
            </UIButton>
          </UISpace>
        }
      >
        <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
          {fetchError && (
            <UIAlert variant="error" showIcon message={formatErrorMessage(fetchError)} />
          )}

          {liveCompat.hasPendingOverrides && (
            <UIAlert
              variant="warning"
              showIcon
              message={t('train.changelog.pendingWarningTitle', undefined, 'Local compatibility overrides differ from the sealed plan')}
              description={t(
                'train.changelog.pendingWarningDesc',
                undefined,
                'Regenerate notes or re-seal the plan in Step 2 to freeze a new digest.',
              )}
            />
          )}

          {activeChangelog && (
            <UIKeyValueList
              columns={3}
              items={[
                {
                  key: 'range',
                  label: t('train.changelog.range', undefined, 'Commit range'),
                  value: `${activeChangelog.range.from} → ${activeChangelog.range.to}`,
                  mono: true,
                },
                {
                  key: 'changelogSha256',
                  label: t('train.changelog.digest', undefined, 'Notes digest'),
                  value: formatShortSha(activeChangelog.changelogSha256, 16),
                  mono: true,
                  copyText: activeChangelog.changelogSha256,
                },
                {
                  key: 'upgradeClass',
                  label: t('train.changelog.compat', undefined, 'Compatibility'),
                  value: (
                    <UITag variant={effectiveMatrix.upgradeClass === 'breaking-migration' ? 'error' : 'success'}>
                      {effectiveMatrix.upgradeClass}
                    </UITag>
                  ),
                },
              ]}
            />
          )}

          {generating && !activeChangelog ? (
            <UISkeleton active lines={8} />
          ) : activeChangelog ? (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <UITypographyText type="secondary" style={{ fontSize: 12 }}>
                  {activeChangelog.llmFallbackReason
                    ? t('train.changelog.fallback', { reason: activeChangelog.llmFallbackReason }, `Standard notes used: ${activeChangelog.llmFallbackReason}`)
                    : t('train.changelog.previewLabel', undefined, 'Generated release notes')}
                </UITypographyText>
                <UISegmented
                  size="small"
                  value={viewMode}
                  onChange={(val) => setViewMode(val as ChangelogViewMode)}
                  options={[
                    { label: 'Markdown', value: 'markdown' },
                    { label: 'JSON', value: 'json' },
                  ]}
                />
              </div>

              {viewMode === 'markdown' ? (
                <div
                  style={{
                    maxHeight: 460,
                    overflow: 'auto',
                    padding: 16,
                    borderRadius: 8,
                    border: '1px solid var(--border-hairline, var(--border-primary))',
                    background: 'var(--bg-secondary)',
                  }}
                >
                  <UIMarkdownViewer content={activeChangelog.markdown} />
                </div>
              ) : (
                <UICodeBlock
                  title="changelog.json"
                  language="json"
                  maxHeight={460}
                  code={JSON.stringify(activeChangelog.json, null, 2)}
                />
              )}
            </div>
          ) : (
            <UIEmptyState
              title={t('train.changelog.emptyTitle', undefined, 'No release notes generated yet')}
              description={t(
                'train.changelog.emptyDesc',
                undefined,
                'Generate release notes to review changes and freeze the digest before approval.',
              )}
            />
          )}
        </UISpace>
      </UICard>

      <CompatibilityMatrixTable
        title={t('train.compat.liveTitle', undefined, 'Live compatibility matrix')}
        matrix={effectiveMatrix}
        breakingChanges={effectiveBreaking}
        onToggleBreaking={onToggleBreaking}
      />
    </UISpace>
  );
}
