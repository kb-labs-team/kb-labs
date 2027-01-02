import React, { useEffect, useState, type ReactNode } from 'react';
import { UIButton, UIPopover, UISegmented, UISelect, UITypographyText, useData, useMutateData, usePluginI18n, useUIMessage } from '@kb-labs/sdk/studio';

import type { ModelCapabilities, ModelSettings } from '../../contracts/index.js';
import type { BackendDescriptorDto } from '../hooks/useAgentHarness';
import { formatExternalEffortLabel, supportedEfforts } from '../model-efforts';
import { ControlChoices, ControlMenu, ControlTrigger } from './WorkspaceControls';
import { LimitsSummary } from './LimitsSummary';
import { getTightestRemainingPercent, scopeLimitsResponse, type AgentLimitsResponse } from '../hooks/useAgentLimits';
import styles from './ModelControls.module.css';
export type { ModelSettings } from '../../contracts/index.js';
export type ModelTier = ModelSettings['tier'];

function formatWindowTokens(tokens: number | undefined): string | null {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) { return null; }
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

export function ModelControls({
  sessionId,
  value,
  onChange,
  disabled,
  header,
  children,
  open: controlledOpen,
  onOpenChange,
  runner,
  externalModel,
  onExternalModel,
  externalEffort,
  onExternalEffort,
  limits,
  limitsRefreshing,
  limitsError,
  onRefreshLimits,
}: {
  sessionId: string | null;
  value: ModelSettings;
  onChange: (value: ModelSettings) => void;
  disabled: boolean;
  header?: ReactNode;
  children?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  runner?: BackendDescriptorDto;
  externalModel?: string;
  onExternalModel?: (model: string) => void;
  externalEffort?: string;
  onExternalEffort?: (effort: string) => void;
  limits?: AgentLimitsResponse | null;
  limitsRefreshing?: boolean;
  limitsError?: string | null;
  onRefreshLimits?: () => void;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = (next: boolean) => { setLocalOpen(next); onOpenChange?.(next); };
  const [messageApi, holder] = useUIMessage();

  const isExternal = Boolean(runner && runner.id !== 'native');
  const supportsTierRouting = !isExternal || runner?.supportsTierRouting === true;
  const supportsModelSelection = isExternal && runner?.supportsModelSelection === true;
  const supportsEffortSelection = isExternal && runner?.supportsEffortSelection === true;

  const capabilities = useData<ModelCapabilities>('/v1/plugins/agents/models/capabilities', { enabled: open && supportsTierRouting });
  const settings = useData<{ modelSettings: ModelSettings }>(
    `/v1/plugins/agents/sessions/${sessionId ?? ''}/settings`, { enabled: !!sessionId && supportsTierRouting });
  const save = useMutateData<ModelSettings, { session: { modelSettings: ModelSettings } }>(
    `/v1/plugins/agents/sessions/${sessionId ?? ''}/settings`, 'PATCH');

  useEffect(() => {
    if (supportsTierRouting && settings.data?.modelSettings) { onChange(settings.data.modelSettings); }
  }, [supportsTierRouting, settings.data, onChange]);

  const changeTier = (tier: ModelTier) => {
    const efforts = supportedEfforts(capabilities.data, tier);
    void change({ tier, effort: efforts.includes(value.effort) ? value.effort : 'default' });
  };
  const change = async (next: ModelSettings) => {
    const previous = value;
    onChange(next);
    if (!sessionId) { return; }
    try { await save.mutateAsync(next); await settings.refetch(); }
    catch (error) { onChange(previous); messageApi.error(error instanceof Error ? error.message : t('model.saveError', undefined, 'Could not save model settings')); }
  };
  const tierLabel = (tier: ModelTier) => {
    const fallback = tier[0]!.toUpperCase() + tier.slice(1);
    return t(`model.tier${fallback}`, undefined, fallback);
  };
  const effortLabel = (effort: ModelSettings['effort']) => {
    const suffix = effort[0]!.toUpperCase() + effort.slice(1);
    return t(`model.effort${suffix}`, undefined, effort);
  };

  const models = runner?.models ?? [];
  const validExternalModel = externalModel && (!models.length || models.some((m) => m.id === externalModel))
    ? externalModel
    : undefined;
  const activeModelId = validExternalModel ?? runner?.defaultModel ?? models[0]?.id;
  const activeModelObj = models.find((m) => m.id === activeModelId);
  const externalEfforts = activeModelObj?.supportedEfforts ?? [];
  const preferredRunnerEffort = runner?.defaultEffort
    && (!externalEfforts.length || externalEfforts.includes(runner.defaultEffort))
    ? runner.defaultEffort
    : undefined;
  const validExternalEffort = externalEffort && (!externalEfforts.length || externalEfforts.includes(externalEffort))
    ? externalEffort
    : undefined;
  const activeEffort = validExternalEffort ?? preferredRunnerEffort ?? activeModelObj?.defaultEffort ?? externalEfforts[0];
  const activeWindowLabel = formatWindowTokens(activeModelObj?.contextWindow);

  const scopedLimits = scopeLimitsResponse(limits, runner?.id);
  const tightestPct = getTightestRemainingPercent(scopedLimits);
  const showQuotaBadge = tightestPct !== null && tightestPct <= 20;
  const quotaBadgeTone = tightestPct !== null && tightestPct <= 0 ? 'exhausted' : 'low';

  const triggerText = isExternal
    ? [
        activeModelObj?.label ?? activeModelId ?? runner?.label ?? 'CLI',
        supportsEffortSelection && activeEffort ? formatExternalEffortLabel(activeEffort, t) : null,
      ].filter(Boolean).join(' · ')
    : [
        value.tier === 'auto' ? t('model.tierAutoShort', undefined, 'Auto') : tierLabel(value.tier),
        value.effort !== 'default' ? effortLabel(value.effort) : null,
      ].filter(Boolean).join(' · ');

  return <>
    {holder}
    <UIPopover trigger="click" placement="topLeft" open={open} onOpenChange={setOpen} content={
      <ControlMenu>
        {header}
        {supportsTierRouting && (
          <>
            {capabilities.isLoading && <UITypographyText>{t('model.loading', undefined, 'Loading model capabilities…')}</UITypographyText>}
            {capabilities.isError && <UIButton onClick={() => void capabilities.refetch()}>{t('model.retry', undefined, 'Retry model settings')}</UIButton>}
            {capabilities.data && <>
              <ControlChoices
                label={t('model.tierLabel', undefined, 'Model tier')}
                tooltip={t(
                  'model.tierTooltip',
                  undefined,
                  'Auto picks a tier for the task. Small — fast and economical for simple edits. Medium — balanced for everyday coding. Large — strongest for complex tasks and debugging.',
                )}
                value={value.tier}
                options={capabilities.data.tiers.map(tier => ({ value: tier, label: tierLabel(tier) }))}
                onChange={tier => changeTier(tier as ModelTier)}
              />
              {supportedEfforts(capabilities.data, value.tier).length > 1 && (
                <ControlChoices label={t('model.effortLabel', undefined, 'Reasoning effort')} value={value.effort}
                  options={supportedEfforts(capabilities.data, value.tier).map(effort => ({ value: effort, label: effortLabel(effort) }))}
                  onChange={effort => void change({ ...value, effort: effort as ModelSettings['effort'] })} />
              )}
            </>}
          </>
        )}
        {supportsModelSelection && (
          <div className={styles.externalSection}>
            {models.length > 0 ? (
              <div className={styles.fieldGroup}>
                <UITypographyText type="secondary" className={styles.defaultLabel}>
                  {t('model.tierLabel', undefined, 'Model')}
                </UITypographyText>
                <UISelect
                  size="small"
                  fullWidth
                  showSearch={models.length > 6}
                  optionFilterProp="label"
                  listHeight={220}
                  aria-label={t('model.tierLabel', undefined, 'Model')}
                  value={activeModelId}
                  disabled={disabled}
                  getPopupContainer={(node) => (node.closest('.ant-popover') as HTMLElement | null) ?? document.body}
                  onChange={(next) => {
                    const selectedId = String(next);
                    onExternalModel?.(selectedId);
                    const m = models.find((item) => item.id === selectedId);
                    if (m?.supportedEfforts?.length && activeEffort && !m.supportedEfforts.includes(activeEffort)) {
                      onExternalEffort?.(m.defaultEffort ?? m.supportedEfforts[0]!);
                    }
                  }}
                  options={models.map((m) => ({
                    value: m.id,
                    label: m.label,
                    description: formatWindowTokens(m.contextWindow) ?? undefined,
                  }))}
                />
              </div>
            ) : (
              <div className={styles.defaultRow}>
                <UITypographyText type="secondary" className={styles.defaultLabel}>
                  {t('model.tierLabel', undefined, 'Model')}
                </UITypographyText>
                <UITypographyText className={styles.defaultValue}>
                  {activeModelId ?? t('model.providerDefault', undefined, 'Provider default')}
                </UITypographyText>
              </div>
            )}

            {supportsEffortSelection && externalEfforts.length > 1 && (
              <div className={styles.fieldGroup}>
                <UITypographyText type="secondary" className={styles.defaultLabel}>
                  {t('model.effortLabel', undefined, 'Reasoning effort')}
                </UITypographyText>
                {externalEfforts.length > 4 ? (
                  <UISelect
                    size="small"
                    fullWidth
                    listHeight={220}
                    aria-label={t('model.effortLabel', undefined, 'Reasoning effort')}
                    value={activeEffort}
                    disabled={disabled}
                    getPopupContainer={(node) => (node.closest('.ant-popover') as HTMLElement | null) ?? document.body}
                    onChange={(next) => onExternalEffort?.(String(next))}
                    options={externalEfforts.map((lvl) => ({
                      value: lvl,
                      label: formatExternalEffortLabel(lvl, t),
                    }))}
                  />
                ) : (
                  <UISegmented
                    block
                    size="sm"
                    name={t('model.effortLabel', undefined, 'Reasoning effort')}
                    aria-label={t('model.effortLabel', undefined, 'Reasoning effort')}
                    value={activeEffort}
                    disabled={disabled}
                    onChange={(next) => onExternalEffort?.(String(next))}
                    options={externalEfforts.map((lvl) => ({
                      value: lvl,
                      label: formatExternalEffortLabel(lvl, t, { compact: true }),
                    }))}
                  />
                )}
              </div>
            )}

            {models.length === 0 && activeWindowLabel && (
              <UITypographyText type="secondary" className={styles.windowHint}>
                {t('model.contextWindowInfo', { window: activeWindowLabel }, `Context window: ${activeWindowLabel} tokens`)}
              </UITypographyText>
            )}
          </div>
        )}
        {children}
        {(scopedLimits || onRefreshLimits) && (
          <LimitsSummary
            limits={scopedLimits}
            title={runner ? t('limits.titleForRunner', { runner: runner.label }, `Limits · ${runner.label}`) : undefined}
            variant="compact"
            isLoading={!scopedLimits && Boolean(limitsRefreshing)}
            isRefreshing={limitsRefreshing}
            refreshError={limitsError}
            onRefresh={onRefreshLimits}
            showWhenUnsupported={isExternal}
          />
        )}
      </ControlMenu>
    }>
      <ControlTrigger label={t('model.settingsAria', undefined, 'Model settings')} icon="ThunderboltOutlined" disabled={disabled}>
        <span className={styles.triggerInner}>
          <span>{triggerText}</span>
          {showQuotaBadge && (
            <span className={styles.quotaBadge} data-tone={quotaBadgeTone}>
              {`${Math.round(tightestPct!)}%`}
            </span>
          )}
        </span>
      </ControlTrigger>
    </UIPopover>
  </>;
}
