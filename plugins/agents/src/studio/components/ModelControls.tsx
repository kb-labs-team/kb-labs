import React, { useEffect, useState, type ReactNode } from 'react';
import { UIButton, UIPopover, UITypographyText, useData, useMutateData, usePluginI18n, useUIMessage } from '@kb-labs/sdk/studio';

import type { ModelCapabilities, ModelSettings } from '../../contracts/index.js';
import { supportedEfforts } from '../model-efforts';
import { ControlChoices, ControlMenu, ControlTrigger } from './WorkspaceControls';
export type { ModelSettings } from '../../contracts/index.js';
export type ModelTier = ModelSettings['tier'];
export function ModelControls({ sessionId, value, onChange, disabled, children, open: controlledOpen, onOpenChange }: {
  sessionId: string | null;
  value: ModelSettings;
  onChange: (value: ModelSettings) => void;
  disabled: boolean;
  children?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = (next: boolean) => { setLocalOpen(next); onOpenChange?.(next); };
  const [messageApi, holder] = useUIMessage();
  const capabilities = useData<ModelCapabilities>('/v1/plugins/agents/models/capabilities', { enabled: open });
  const settings = useData<{ modelSettings: ModelSettings }>(
    `/v1/plugins/agents/sessions/${sessionId ?? ''}/settings`, { enabled: !!sessionId });
  const save = useMutateData<ModelSettings, { session: { modelSettings: ModelSettings } }>(
    `/v1/plugins/agents/sessions/${sessionId ?? ''}/settings`, 'PATCH');
  useEffect(() => {
    if (settings.data?.modelSettings) { onChange(settings.data.modelSettings); }
  }, [settings.data, onChange]);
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
  return <>
    {holder}
    <UIPopover trigger="click" placement="topLeft" open={open} onOpenChange={setOpen} content={
      <ControlMenu>
        {capabilities.isLoading && <UITypographyText>{t('model.loading', undefined, 'Loading model capabilities…')}</UITypographyText>}
        {capabilities.isError && <UIButton onClick={() => void capabilities.refetch()}>{t('model.retry', undefined, 'Retry model settings')}</UIButton>}
        {capabilities.data && <>
          <ControlChoices label={t('model.tierLabel', undefined, 'Model tier')} value={value.tier}
            options={capabilities.data.tiers.map(tier => ({ value: tier, label: tierLabel(tier) }))}
            onChange={tier => changeTier(tier as ModelTier)} />
          {supportedEfforts(capabilities.data, value.tier).length > 1
            ? <ControlChoices label={t('model.effortLabel', undefined, 'Reasoning effort')} value={value.effort}
                options={supportedEfforts(capabilities.data, value.tier).map(effort => ({ value: effort, label: effortLabel(effort) }))}
                onChange={effort => void change({ ...value, effort: effort as ModelSettings['effort'] })} />
            : <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <UITypographyText type="secondary" style={{ fontSize: 12, fontWeight: 600 }}>{t('model.effortLabel', undefined, 'Reasoning effort')}</UITypographyText>
                <UITypographyText style={{ fontSize: 13 }}>{t('model.providerDefault', undefined, 'Provider default')}</UITypographyText>
              </div>}
        </>}
        {children}
      </ControlMenu>
    }>
      <ControlTrigger label={t('model.settingsAria', undefined, 'Model settings')} icon="ThunderboltOutlined" disabled={disabled}>
        {value.tier === 'auto' ? t('model.tierAutoTrigger', undefined, 'Model auto') : tierLabel(value.tier)} · {effortLabel(value.effort)}
      </ControlTrigger>
    </UIPopover>
  </>;
}
