import React, { useEffect, useState, type ReactNode } from 'react';
import { UIButton, UIPopover, UITypographyText, useData, useMutateData, useUIMessage } from '@kb-labs/sdk/studio';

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
    catch (error) { onChange(previous); messageApi.error(error instanceof Error ? error.message : 'Could not save model settings'); }
  };
  return <>
    {holder}
    <UIPopover trigger="click" placement="topLeft" open={open} onOpenChange={setOpen} content={
      <ControlMenu>
        {capabilities.isLoading && <UITypographyText>Loading model capabilities…</UITypographyText>}
        {capabilities.isError && <UIButton onClick={() => void capabilities.refetch()}>Retry model settings</UIButton>}
        {capabilities.data && <>
          <ControlChoices label="Model tier" value={value.tier}
            options={capabilities.data.tiers.map(tier => ({ value: tier, label: tier[0]!.toUpperCase() + tier.slice(1) }))}
            onChange={tier => changeTier(tier as ModelTier)} />
          {supportedEfforts(capabilities.data, value.tier).length > 1
            ? <ControlChoices label="Reasoning effort" value={value.effort}
                options={supportedEfforts(capabilities.data, value.tier).map(effort => ({ value: effort, label: effort }))}
                onChange={effort => void change({ ...value, effort: effort as ModelSettings['effort'] })} />
            : <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <UITypographyText type="secondary" style={{ fontSize: 12, fontWeight: 600 }}>Reasoning effort</UITypographyText>
                <UITypographyText style={{ fontSize: 13 }}>Provider default</UITypographyText>
              </div>}
        </>}
        {children}
      </ControlMenu>
    }>
      <ControlTrigger label="Model settings" icon="ThunderboltOutlined" disabled={disabled}>
        {value.tier === 'auto' ? 'Model auto' : value.tier[0]!.toUpperCase() + value.tier.slice(1)} · {value.effort}
      </ControlTrigger>
    </UIPopover>
  </>;
}
