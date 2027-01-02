import React, { useEffect, useState } from 'react';
import {
  UIButton, UIIcon, UIInputTextArea, UITooltip, UIModal, UISkeletonDetail, UITypographyText,
  UIList, UIListItem, UIStack, UIFlex, useData, useMutateData, usePluginI18n, useUIMessage,
} from '@kb-labs/sdk/studio';
import { WorkspaceMarkdown } from './WorkspaceMarkdown';
import type { ToolAccess } from './WorkspaceControls';
import type {
  ApproveAndExecutePlanRequest,
  ApproveAndExecutePlanResponse,
  ModelSettings,
  PlanFeedbackRequest,
  PlanFeedbackResponse,
  TaskPlan,
} from '../../contracts/index.js';

export function PlanReview({ sessionId, disabled, onStarted, access, model, open: controlledOpen, onOpenChange }: {
  sessionId: string;
  disabled: boolean;
  onStarted: (runId: string) => void;
  access: ToolAccess;
  model: ModelSettings;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (onOpenChange) { onOpenChange(next); }
    else { setInternalOpen(next); }
  };
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    if (!open) { return; }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (feedbackOpen) {
          event.stopPropagation();
          setFeedbackOpen(false);
        } else {
          setOpen(false);
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, feedbackOpen]);

  const [messageApi, holder] = useUIMessage();
  const base = `/v1/plugins/agents/sessions/${sessionId}/plan`;
  const plan = useData<{ plan: TaskPlan | null; revision?: string; specMarkdown?: string }>(base, { enabled: open, staleTime: 0 });
  const approveAndExecute = useMutateData<ApproveAndExecutePlanRequest, ApproveAndExecutePlanResponse>(
    base + '/approve-and-execute',
    'POST',
  );
  const sendFeedback = useMutateData<PlanFeedbackRequest, PlanFeedbackResponse>(
    base + '/feedback',
    'POST',
  );
  const decline = useMutateData<{ revision: string }, unknown>(base + '/decline', 'POST');
  const revision = plan.data?.revision;

  const approveAndRunCurrent = async () => {
    if (!revision) { return; }
    try {
      const result = await approveAndExecute.mutateAsync({
        revision,
        tier: model.tier,
        effort: model.effort,
        toolPolicy: { mode: access },
      });
      setOpen(false);
      setFeedbackOpen(false);
      onStarted(result.runId);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('plan.executeError', undefined, 'Plan execution failed'));
      void plan.refetch();
    }
  };

  const submitFeedbackCurrent = async () => {
    if (!revision || !feedback.trim()) { return; }
    try {
      const result = await sendFeedback.mutateAsync({
        revision,
        feedback: feedback.trim(),
        tier: model.tier,
        effort: model.effort,
        toolPolicy: { mode: access },
      });
      setFeedback('');
      setFeedbackOpen(false);
      setOpen(false);
      onStarted(result.runId);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('plan.feedbackError', undefined, 'Could not submit plan feedback'));
      void plan.refetch();
    }
  };

  const declineCurrent = async () => {
    if (!revision) { return; }
    try {
      await decline.mutateAsync({ revision });
      setOpen(false);
      setFeedbackOpen(false);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('plan.declineError', undefined, 'Could not decline plan'));
      void plan.refetch();
    }
  };

  const close = () => { setOpen(false); setFeedbackOpen(false); };
  const reviewLabel = t('plan.review', undefined, 'Review plan');
  const busy = approveAndExecute.isLoading || sendFeedback.isLoading || decline.isLoading;

  return <>
    {holder}
    {controlledOpen === undefined && (
      <UITooltip title={reviewLabel} trigger={['hover', 'focus']}><span><UIButton size="small" variant="text" aria-label={reviewLabel} aria-expanded={open} icon={<UIIcon name="FileTextOutlined" />} disabled={disabled} onClick={() => setOpen(true)} /></span></UITooltip>
    )}
    <UIModal open={open} title={reviewLabel} width="large" footer={null} onCancel={close}>
      {plan.isLoading && <UISkeletonDetail variant="document" />}
      {plan.isError && <UIButton onClick={() => void plan.refetch()}>{t('plan.retry', undefined, 'Retry plan')}</UIButton>}
      {!plan.isLoading && !plan.isError && !plan.data?.plan && <UITypographyText type="secondary">{t('plan.empty', undefined, 'No plan available')}</UITypographyText>}
      {plan.data?.plan && <UIStack spacing={3}>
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
        {feedbackOpen && (
          <UIStack spacing={2}>
            <UIInputTextArea
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              placeholder={t('plan.feedbackPlaceholder', undefined, 'Describe what to change in this plan…')}
              aria-label={t('plan.feedbackAria', undefined, 'Plan revision feedback')}
              autoSize={{ minRows: 2, maxRows: 5 }}
              disabled={disabled || busy}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && feedback.trim()) {
                  e.preventDefault();
                  void submitFeedbackCurrent();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setFeedbackOpen(false);
                }
              }}
            />
            <UIFlex gap={2} justify="end">
              <UIButton size="small" disabled={busy} onClick={() => { setFeedbackOpen(false); setFeedback(''); }}>
                {t('common.cancel', undefined, 'Cancel')}
              </UIButton>
              <UIButton size="small" variant="primary" disabled={!revision || !feedback.trim() || disabled || busy}
                loading={sendFeedback.isLoading} onClick={() => void submitFeedbackCurrent()}>
                {t('plan.sendFeedback', undefined, 'Send feedback')}
              </UIButton>
            </UIFlex>
          </UIStack>
        )}
        <UIFlex gap={2} wrap="wrap" justify="between">
          <UIFlex gap={2} wrap="wrap">
            {plan.data.plan.status === 'approved' && (
              <UIButton size="small" disabled={!revision || disabled || busy} onClick={() => void declineCurrent()}>
                {t('plan.decline', undefined, 'Revoke approval')}
              </UIButton>
            )}
            {!feedbackOpen && (
              <UIButton size="small" disabled={!revision || disabled || busy} onClick={() => setFeedbackOpen(true)}>
                {t('plan.requestChanges', undefined, 'Request changes')}
              </UIButton>
            )}
          </UIFlex>
          <UIButton size="small" variant="primary" disabled={!revision || disabled || busy}
            loading={approveAndExecute.isLoading} onClick={() => void approveAndRunCurrent()}>
            {t('plan.approveAndRun', undefined, 'Approve & Run')}
          </UIButton>
        </UIFlex>
      </UIStack>}
    </UIModal>
  </>;
}
