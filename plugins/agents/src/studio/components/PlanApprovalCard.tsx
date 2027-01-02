import React, { useState } from 'react';
import {
  UIButton,
  UIIcon,
  UIInputTextArea,
  UIList,
  UIListItem,
  UITag,
  UITypographyText,
  useMutateData,
  usePluginI18n,
  useUIMessage,
} from '@kb-labs/sdk/studio';
import type {
  ApproveAndExecutePlanRequest,
  ApproveAndExecutePlanResponse,
  ModelSettings,
  PlanFeedbackRequest,
  PlanFeedbackResponse,
  TaskPlan,
} from '../../contracts/index.js';
import type { ToolAccess } from './WorkspaceControls';
import { WorkspaceMarkdown } from './WorkspaceMarkdown';
import styles from './PlanApprovalCard.module.css';

export interface PlanApprovalCardProps {
  sessionId: string;
  plan: TaskPlan;
  revision: string;
  specMarkdown?: string;
  disabled: boolean;
  access: ToolAccess;
  model: ModelSettings;
  onStarted: (runId: string) => void;
  onChanged: () => void;
  onOpenFullPlan?: () => void;
}

export function PlanApprovalCard({
  sessionId,
  plan,
  revision,
  specMarkdown,
  disabled,
  access,
  model,
  onStarted,
  onChanged,
  onOpenFullPlan,
}: PlanApprovalCardProps) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const [messageApi, holder] = useUIMessage();
  const [expanded, setExpanded] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedback, setFeedback] = useState('');

  const base = `/v1/plugins/agents/sessions/${sessionId}/plan`;
  const approveAndExecute = useMutateData<ApproveAndExecutePlanRequest, ApproveAndExecutePlanResponse>(
    `${base}/approve-and-execute`,
    'POST',
  );
  const submitFeedback = useMutateData<PlanFeedbackRequest, PlanFeedbackResponse>(
    `${base}/feedback`,
    'POST',
  );
  const decline = useMutateData<{ revision: string }, unknown>(`${base}/decline`, 'POST');

  const handleApproveAndRun = async () => {
    try {
      const result = await approveAndExecute.mutateAsync({
        revision,
        tier: model.tier,
        effort: model.effort,
        toolPolicy: { mode: access },
      });
      onChanged();
      onStarted(result.runId);
    } catch (error) {
      messageApi.error(
        error instanceof Error
          ? error.message
          : t('plan.executeError', undefined, 'Plan execution failed'),
      );
      onChanged();
    }
  };

  const handleSendFeedback = async () => {
    const trimmed = feedback.trim();
    if (!trimmed) { return; }
    try {
      const result = await submitFeedback.mutateAsync({
        revision,
        feedback: trimmed,
        tier: model.tier,
        effort: model.effort,
        toolPolicy: { mode: access },
      });
      setFeedback('');
      setFeedbackOpen(false);
      onChanged();
      onStarted(result.runId);
    } catch (error) {
      messageApi.error(
        error instanceof Error
          ? error.message
          : t('plan.feedbackError', undefined, 'Could not submit plan feedback'),
      );
      onChanged();
    }
  };

  const handleDecline = async () => {
    try {
      await decline.mutateAsync({ revision });
      onChanged();
    } catch (error) {
      messageApi.error(
        error instanceof Error
          ? error.message
          : t('plan.declineError', undefined, 'Could not decline plan'),
      );
      onChanged();
    }
  };

  const busy = approveAndExecute.isLoading || submitFeedback.isLoading || decline.isLoading;

  return (
    <section
      className={styles.card}
      aria-label={t('plan.cardAria', undefined, 'Plan awaiting review')}
    >
      {holder}
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <UIIcon name="FileTextOutlined" size="sm" color="secondary" />
          <span className={styles.title}>{plan.task}</span>
          <UITag variant={plan.status === 'approved' ? 'success' : 'default'}>
            {plan.status === 'approved'
              ? t('plan.statusApproved', undefined, 'Approved')
              : plan.status === 'spec_ready'
                ? t('plan.statusSpecReady', undefined, 'Spec ready')
                : t('plan.statusDraft', undefined, 'Draft')}
          </UITag>
        </div>
        <div className={styles.actionsLeft}>
          <UIButton
            size="small"
            variant="text"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded
              ? t('plan.hidePreview', undefined, 'Hide preview')
              : t('plan.showPreview', undefined, 'Preview')}
          </UIButton>
          {onOpenFullPlan && (
            <UIButton size="small" variant="text" onClick={onOpenFullPlan}>
              {t('plan.openFull', undefined, 'Open full plan')}
            </UIButton>
          )}
        </div>
      </div>

      {expanded && (
        <div className={styles.preview}>
          {plan.markdown ? (
            <WorkspaceMarkdown content={plan.markdown} />
          ) : (
            !!plan.phases.length && (
              <UIList
                size="small"
                dataSource={plan.phases}
                renderItem={(phase) => (
                  <UIListItem>
                    <UITypographyText strong>{phase.name}</UITypographyText>
                  </UIListItem>
                )}
              />
            )
          )}
          {specMarkdown && (
            <section aria-label={t('plan.specAria', undefined, 'Detailed specification')}>
              <UITypographyText strong>{t('plan.specAria', undefined, 'Detailed specification')}</UITypographyText>
              <WorkspaceMarkdown content={specMarkdown} />
            </section>
          )}
        </div>
      )}

      {feedbackOpen && (
        <div className={styles.feedbackBox}>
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
                void handleSendFeedback();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setFeedbackOpen(false);
              }
            }}
          />
          <div className={styles.actionsRight}>
            <UIButton
              size="small"
              onClick={() => {
                setFeedbackOpen(false);
                setFeedback('');
              }}
              disabled={busy}
            >
              {t('common.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton
              size="small"
              variant="primary"
              disabled={!feedback.trim() || disabled || busy}
              loading={submitFeedback.isLoading}
              onClick={() => void handleSendFeedback()}
            >
              {t('plan.sendFeedback', undefined, 'Send feedback')}
            </UIButton>
          </div>
        </div>
      )}

      <div className={styles.actions}>
        <div className={styles.actionsLeft}>
          {plan.status === 'approved' && (
            <UIButton
              size="small"
              variant="text"
              disabled={disabled || busy}
              onClick={() => void handleDecline()}
            >
              {t('plan.decline', undefined, 'Revoke approval')}
            </UIButton>
          )}
          {!feedbackOpen && (
            <UIButton
              size="small"
              disabled={disabled || busy}
              onClick={() => setFeedbackOpen(true)}
            >
              {t('plan.requestChanges', undefined, 'Request changes')}
            </UIButton>
          )}
        </div>
        <div className={styles.actionsRight}>
          <UIButton
            size="small"
            variant="primary"
            disabled={disabled || busy}
            loading={approveAndExecute.isLoading}
            onClick={() => void handleApproveAndRun()}
          >
            {t('plan.approveAndRun', undefined, 'Approve & Run')}
          </UIButton>
        </div>
      </div>
    </section>
  );
}
