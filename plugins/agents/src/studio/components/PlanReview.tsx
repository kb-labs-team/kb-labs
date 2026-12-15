import React, { useEffect, useState } from 'react';
import {
  UIButton, UIIcon, UITooltip, UIModal, UISpin, UIMarkdownViewer, UITypographyText,
  UIList, UIListItem, UIStack, UIFlex, useData, useMutateData, useUIMessage,
} from '@kb-labs/sdk/studio';
import type { WorkspaceOptions, ToolAccess } from './WorkspaceControls';
import type { ModelSettings, TaskPlan } from '../../contracts/index.js';

export function PlanReview({ sessionId, disabled, onStarted, workspace, access, model }: {
  sessionId: string; disabled: boolean; onStarted: (runId: string) => void;
  workspace: WorkspaceOptions; access: ToolAccess; model: ModelSettings;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) { return; }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); setApprovedRevision(null); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open]);
  const [approvedRevision, setApprovedRevision] = useState<string | null>(null);
  const [messageApi, holder] = useUIMessage();
  const base = `/v1/plugins/agents/sessions/${sessionId}/plan`;
  const plan = useData<{ plan: TaskPlan | null; revision?: string; specMarkdown?: string }>(base, { enabled: open, staleTime: 0 });
  const approve = useMutateData<{ revision: string }, { plan: TaskPlan; revision?: string }>(base + '/approve', 'POST');
  const decline = useMutateData<{ revision: string }, unknown>(base + '/decline', 'POST');
  const execute = useMutateData<{
    revision: string; workspace?: { mode: 'worktree'; sourceRef?: string };
    toolPolicy: { mode: ToolAccess }; tier: ModelSettings['tier']; effort: ModelSettings['effort'];
  }, { runId: string }>(base + '/execute', 'POST');
  const revision = plan.data?.revision;
  const approveCurrent = async () => {
    if (!revision) { return; }
    try {
      await approve.mutateAsync({ revision });
      setApprovedRevision(revision);
    } catch (error) {
      setApprovedRevision(null);
      messageApi.error(error instanceof Error ? error.message : 'Plan approval failed');
      void plan.refetch();
    }
  };
  const executeCurrent = async () => {
    if (!revision || revision !== approvedRevision) { return; }
    try {
      const result = await execute.mutateAsync({
        revision, tier: model.tier, effort: model.effort, toolPolicy: { mode: access },
        workspace: workspace.mode === 'worktree' ? { mode: 'worktree', sourceRef: workspace.sourceRef?.trim() || undefined } : undefined,
      });
      setOpen(false);
      setApprovedRevision(null);
      onStarted(result.runId);
    } catch (error) {
      setApprovedRevision(null);
      messageApi.error(error instanceof Error ? error.message : 'Plan execution failed');
      void plan.refetch();
    }
  };
  const declineCurrent = async () => {
    if (!revision) { return; }
    try {
      await decline.mutateAsync({ revision });
      setOpen(false);
      setApprovedRevision(null);
    } catch (error) {
      setApprovedRevision(null);
      messageApi.error(error instanceof Error ? error.message : 'Could not decline plan');
      void plan.refetch();
    }
  };
  const close = () => { setOpen(false); setApprovedRevision(null); };
  return <>
    {holder}
    <UITooltip title="Review plan" trigger={['hover', 'focus']}><span><UIButton size="small" variant="text" aria-label="Review plan" aria-expanded={open} icon={<UIIcon name="FileTextOutlined" />} disabled={disabled} onClick={() => {
      setApprovedRevision(null);
      setOpen(true);
    }} /></span></UITooltip>
    <UIModal open={open} title="Review plan" width="large" footer={null} onCancel={close}>
      {plan.isLoading && <UISpin size="small" />}
      {plan.isError && <UIButton onClick={() => void plan.refetch()}>Retry plan</UIButton>}
      {!plan.isLoading && !plan.isError && !plan.data?.plan && <UITypographyText type="secondary">No plan available</UITypographyText>}
      {plan.data?.plan && <div>
        <UITypographyText strong>{plan.data.plan.task}</UITypographyText>
        {plan.data.plan.markdown
          ? <UIMarkdownViewer content={plan.data.plan.markdown} />
          : !!plan.data.plan.phases.length && <UIList size="small" dataSource={plan.data.plan.phases} renderItem={phase =>
            <UIListItem><UIStack spacing={1}>
              <UITypographyText strong>{phase.name}</UITypographyText>
              {!!phase.steps.length && <UIList size="small" dataSource={phase.steps} renderItem={step => <UIListItem>{step.action}</UIListItem>} />}
            </UIStack></UIListItem>} />}
        {plan.data.specMarkdown && <section aria-label="Detailed specification">
          <UITypographyText strong>Detailed specification</UITypographyText>
          <UIMarkdownViewer content={plan.data.specMarkdown} />
        </section>}
        <UIFlex gap={2} wrap="wrap">
          <UIButton size="small" disabled={!revision || decline.isLoading} onClick={() => void declineCurrent()}>Decline plan</UIButton>
          <UIButton size="small" disabled={!revision || disabled || approve.isLoading || approvedRevision === revision}
            onClick={() => void approveCurrent()}>Approve plan</UIButton>
          <UIButton size="small" variant="primary" disabled={!revision || approvedRevision !== revision || disabled || execute.isLoading}
            onClick={() => void executeCurrent()}>Execute approved plan</UIButton>
        </UIFlex>
      </div>}
    </UIModal>
  </>;
}
