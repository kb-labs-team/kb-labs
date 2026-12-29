import React, { useEffect, useState } from 'react';
import {
  UIButton, UIIcon, UITooltip, UIModal, UISkeletonDetail, UITypographyText,
  UIList, UIListItem, UIStack, UIFlex, useData, useMutateData, usePluginI18n, useUIMessage,
} from '@kb-labs/sdk/studio';
import { WorkspaceMarkdown } from './WorkspaceMarkdown';
import type { ToolAccess } from './WorkspaceControls';
import type { ModelSettings, TaskPlan } from '../../contracts/index.js';

export function PlanReview({ sessionId, disabled, onStarted, access, model }: {
  sessionId: string; disabled: boolean; onStarted: (runId: string) => void;
  access: ToolAccess; model: ModelSettings;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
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
    revision: string;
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
      messageApi.error(error instanceof Error ? error.message : t('plan.approveError', undefined, 'Plan approval failed'));
      void plan.refetch();
    }
  };
  const executeCurrent = async () => {
    if (!revision || revision !== approvedRevision) { return; }
    try {
      const result = await execute.mutateAsync({
        revision, tier: model.tier, effort: model.effort, toolPolicy: { mode: access },
      });
      setOpen(false);
      setApprovedRevision(null);
      onStarted(result.runId);
    } catch (error) {
      setApprovedRevision(null);
      messageApi.error(error instanceof Error ? error.message : t('plan.executeError', undefined, 'Plan execution failed'));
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
      messageApi.error(error instanceof Error ? error.message : t('plan.declineError', undefined, 'Could not decline plan'));
      void plan.refetch();
    }
  };
  const close = () => { setOpen(false); setApprovedRevision(null); };
  const reviewLabel = t('plan.review', undefined, 'Review plan');
  return <>
    {holder}
    <UITooltip title={reviewLabel} trigger={['hover', 'focus']}><span><UIButton size="small" variant="text" aria-label={reviewLabel} aria-expanded={open} icon={<UIIcon name="FileTextOutlined" />} disabled={disabled} onClick={() => {
      setApprovedRevision(null);
      setOpen(true);
    }} /></span></UITooltip>
    <UIModal open={open} title={reviewLabel} width="large" footer={null} onCancel={close}>
      {plan.isLoading && <UISkeletonDetail variant="document" />}
      {plan.isError && <UIButton onClick={() => void plan.refetch()}>{t('plan.retry', undefined, 'Retry plan')}</UIButton>}
      {!plan.isLoading && !plan.isError && !plan.data?.plan && <UITypographyText type="secondary">{t('plan.empty', undefined, 'No plan available')}</UITypographyText>}
      {plan.data?.plan && <div>
        <UITypographyText strong>{plan.data.plan.task}</UITypographyText>
        {plan.data.plan.markdown
          ? <WorkspaceMarkdown content={plan.data.plan.markdown} />
          : !!plan.data.plan.phases.length && <UIList size="small" dataSource={plan.data.plan.phases} renderItem={phase =>
            <UIListItem><UIStack spacing={1}>
              <UITypographyText strong>{phase.name}</UITypographyText>
              {!!phase.steps.length && <UIList size="small" dataSource={phase.steps} renderItem={step => <UIListItem>{step.action}</UIListItem>} />}
            </UIStack></UIListItem>} />}
        {plan.data.specMarkdown && <section aria-label={t('plan.specAria', undefined, 'Detailed specification')}>
          <UITypographyText strong>{t('plan.specAria', undefined, 'Detailed specification')}</UITypographyText>
          <WorkspaceMarkdown content={plan.data.specMarkdown} />
        </section>}
        <UIFlex gap={2} wrap="wrap">
          <UIButton size="small" disabled={!revision || decline.isLoading} onClick={() => void declineCurrent()}>{t('plan.decline', undefined, 'Decline plan')}</UIButton>
          <UIButton size="small" disabled={!revision || disabled || approve.isLoading || approvedRevision === revision}
            onClick={() => void approveCurrent()}>{t('plan.approve', undefined, 'Approve plan')}</UIButton>
          <UIButton size="small" variant="primary" disabled={!revision || approvedRevision !== revision || disabled || execute.isLoading}
            onClick={() => void executeCurrent()}>{t('plan.execute', undefined, 'Execute approved plan')}</UIButton>
        </UIFlex>
      </div>}
    </UIModal>
  </>;
}
