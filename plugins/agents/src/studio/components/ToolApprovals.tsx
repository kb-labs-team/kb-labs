import React, { useRef, useState } from 'react';
import { UIButton, UITypographyText, useMutateData, usePluginI18n, useUITheme } from '@kb-labs/sdk/studio';
import type { ToolConfirmation, ToolConfirmationDecision } from '../../contracts/index.js';
import { AgentGateCard } from './AgentGateCard';
import styles from './ToolApprovals.module.css';

type Answer = {
  id: string;
  expectedVersion: number;
  answer: ToolConfirmationDecision;
  requestKey: string;
};

function ToolApproval({ request, hidden, setHidden, onAnswered }: {
  request: ToolConfirmation;
  hidden: boolean;
  setHidden: (id: string, hidden: boolean) => void;
  onAnswered?: (decision: ToolConfirmationDecision) => void;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const { token } = useUITheme();
  const mutation = useMutateData<Answer>('/v1/activity/activity.interaction.answer');
  const submitting = useRef(false);
  const [failed, setFailed] = useState(false);
  const deadline = request.expiresAt ? Date.parse(request.expiresAt) : Infinity;

  function answer(value: ToolConfirmationDecision) {
    if (submitting.current || Date.now() >= deadline) { return; }
    submitting.current = true;
    setFailed(false);
    setHidden(request.id, true);
    mutation.mutate({
      id: request.id, expectedVersion: request.version, answer: value, requestKey: crypto.randomUUID(),
    }, {
      onSuccess: () => {
        onAnswered?.(value);
      },
      onError: () => {
        submitting.current = false;
        if (Date.now() < deadline) {
          setFailed(true);
          setHidden(request.id, false);
        }
      },
    });
  }

  const command = request.command?.trim() ? request.command : undefined;
  const cwd = request.cwd?.trim();
  const decisions = new Set<ToolConfirmationDecision>(request.allowedDecisions ?? ['approve', 'decline']);
  if (hidden) { return null; }

  const secondaryActions = (
    <>
      {decisions.has('approve_project') && (
        <UIButton size="small" disabled={mutation.isLoading} onClick={() => answer('approve_project')}>
          {t('approvals.allowProjectShort', undefined, 'This project')}
        </UIButton>
      )}
      {decisions.has('approve_session') && (
        <UIButton size="small" disabled={mutation.isLoading} onClick={() => answer('approve_session')}>
          {t('approvals.allowSession', undefined, 'This chat')}
        </UIButton>
      )}
      {decisions.has('approve_session_edits') && (
        <UIButton size="small" disabled={mutation.isLoading} onClick={() => answer('approve_session_edits')}>
          {t('approvals.acceptEditsChat', undefined, 'Accept edits in chat')}
        </UIButton>
      )}
      {decisions.has('approve_session_dev_commands') && (
        <UIButton size="small" disabled={mutation.isLoading} onClick={() => answer('approve_session_dev_commands')}>
          {t('approvals.allowDevCommandsChat', undefined, 'Allow tests & builds in chat')}
        </UIButton>
      )}
    </>
  );

  return (
    <AgentGateCard
      title={command ? t('approvals.allowCommand', undefined, 'Allow this command?') : t('approvals.allowOperation', undefined, 'Allow this operation?')}
      risk={request.risk}
      statusLabel={t('approvals.waiting', undefined, 'Waiting for approval')}
      expiresAt={request.expiresAt}
      busy={mutation.isLoading}
      error={failed ? t('approvals.sendError', undefined, 'Could not send the decision. Try again.') : undefined}
      declineLabel={t('approvals.deny', undefined, 'Deny')}
      approveLabel={t('approvals.allowOnce', undefined, 'Allow once')}
      secondaryActions={secondaryActions}
      onDecline={() => answer('decline')}
      onApproveOnce={() => answer('approve')}
      onApprovePrimary={() => answer('approve')}
    >
      <div role="alert" className={styles.alertBody}>
        {command ? <code className={styles.commandCode} style={{ background: token.colorFillSecondary }}>{command}</code> : <div className={styles.prompt}>{request.prompt}</div>}
        {cwd && cwd !== '.' && cwd !== './' && (
          <div style={{ color: token.colorTextSecondary }}>
            {t('approvals.workingDirectory', undefined, 'Working directory')} <code>{cwd}</code>
          </div>
        )}
        {request.devTrustNote && (
          <UITypographyText type="secondary" style={{ fontSize: 11.5 }}>
            {t('approvals.devTrustNote', undefined, 'Test and build commands run code from this repository on this machine without network isolation.')}
          </UITypographyText>
        )}
      </div>
    </AgentGateCard>
  );
}

export function ToolApprovals({ requests, onAnswered }: {
  requests: ToolConfirmation[];
  onAnswered?: (decision: ToolConfirmationDecision) => void;
}) {
  const { token } = useUITheme();
  const { t } = usePluginI18n('@kb-labs/agents');
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(() => new Set());
  function setHidden(id: string, hidden: boolean) {
    setHiddenIds(previous => {
      const next = new Set(previous);
      if (hidden) { next.add(id); } else { next.delete(id); }
      return next;
    });
  }
  if (!requests.length) { return null; }
  return (
    <section
      aria-label={t('approvals.ariaLabel', undefined, 'Tool approval')}
      className={`${styles.container} ${requests.every(request => hiddenIds.has(request.id)) ? styles.containerHidden : styles.containerVisible}`}
      style={{
        borderBottom: '1px solid ' + token.colorBorderSecondary,
        color: token.colorText,
      }}
    >
      {requests.map(request => (
        <ToolApproval
          key={request.id}
          request={request}
          hidden={hiddenIds.has(request.id)}
          setHidden={setHidden}
          onAnswered={onAnswered}
        />
      ))}
    </section>
  );
}
