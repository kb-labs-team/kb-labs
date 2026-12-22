import React, { useEffect, useRef, useState } from 'react';
import { UIButton, UICheckbox, UIIcon, UITypographyText, useMutateData, usePluginI18n, useUITheme } from '@kb-labs/sdk/studio';
import type { ToolConfirmation } from '../../contracts/index.js';

type Answer = {
  id: string;
  expectedVersion: number;
  answer: 'approve' | 'approve_project' | 'decline';
  requestKey: string;
};

function ToolApproval({ request, hidden, setHidden }: {
  request: ToolConfirmation; hidden: boolean; setHidden: (id: string, hidden: boolean) => void;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const mutation = useMutateData<Answer>('/v1/activity/activity.interaction.answer');
  const [remember, setRemember] = useState(false);
  const submitting = useRef(false);
  const [failed, setFailed] = useState(false);
  const deadline = request.expiresAt ? Date.parse(request.expiresAt) : Infinity;
  const [expired, setExpired] = useState(() => Date.now() >= deadline);
  useEffect(() => {
    if (!Number.isFinite(deadline)) { return; }
    const timer = setTimeout(() => setExpired(true), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline]);

  function answer(value: Answer['answer']) {
    if (submitting.current || Date.now() >= deadline) { return; }
    submitting.current = true;
    setFailed(false);
    setHidden(request.id, true);
    mutation.mutate({
      id: request.id, expectedVersion: request.version, answer: value, requestKey: crypto.randomUUID(),
    }, { onError: () => {
      submitting.current = false;
      if (Date.now() < deadline) {
        setFailed(true);
        setHidden(request.id, false);
      }
    } });
  }

  const command = request.command?.trim() ? request.command : undefined;
  const cwd = request.cwd?.trim();
  const { token } = useUITheme();
  if (hidden) { return null; }
  return <div style={{ display: 'grid', gap: 10, padding: '14px 16px' }}>
    <div role="alert" style={{ display: 'grid', gap: 8, overflowWrap: 'anywhere' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600 }}>
        <UIIcon name="SafetyCertificateOutlined" style={{ color: token.colorWarning, fontSize: 17 }} />
        {command ? t('approvals.allowCommand', undefined, 'Allow this command?') : t('approvals.allowOperation', undefined, 'Allow this operation?')}
      </div>
      {command ? <code style={{
        display: 'block', padding: '8px 10px', borderRadius: 6, background: token.colorFillSecondary,
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', whiteSpace: 'pre-wrap',
      }}>{command}</code> : <div style={{ whiteSpace: 'pre-wrap' }}>{request.prompt}</div>}
      {cwd && cwd !== '.' && cwd !== './' && <div style={{ color: token.colorTextSecondary }}>
        {t('approvals.workingDirectory', undefined, 'Working directory')} <code>{cwd}</code>
      </div>}
    </div>
    <div role="status" style={{ color: token.colorTextSecondary, fontSize: 12 }}>
      {expired ? t('approvals.expired', undefined, 'Request expired') : t('approvals.waiting', undefined, 'Waiting for approval')}
      {!expired && request.risk && ` · ${t('approvals.riskSuffix', { risk: request.risk }, `${request.risk} risk`)}`}
    </div>
    {!expired && <>
      {failed && <div role="alert"><UITypographyText type="danger">{t('approvals.sendError', undefined, 'Could not send the decision. Try again.')}</UITypographyText></div>}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <div>{request.rememberable && <UICheckbox checked={remember} disabled={mutation.isLoading} onChange={setRemember}>
          {t('approvals.rememberProject', undefined, 'Remember for this project')}
        </UICheckbox>}</div>
        <div style={{ display: 'flex', gap: 8 }}>
          <UIButton size="small" disabled={mutation.isLoading} onClick={() => answer('decline')}>{t('approvals.deny', undefined, 'Deny')}</UIButton>
          <UIButton size="small" variant="primary" disabled={mutation.isLoading} onClick={() => answer(remember ? 'approve_project' : 'approve')}>
            {remember ? t('approvals.allowProject', undefined, 'Allow for project') : t('approvals.allowOnce', undefined, 'Allow once')}
          </UIButton>
        </div>
      </div>
    </>}
  </div>;
}

export function ToolApprovals({ requests }: { requests: ToolConfirmation[] }) {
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
  return <section aria-label={t('approvals.ariaLabel', undefined, 'Tool approval')} style={{
    maxHeight: '40dvh', overflowY: 'auto', display: requests.every(request => hiddenIds.has(request.id)) ? 'none' : 'grid',
    borderBottom: '1px solid ' + token.colorBorderSecondary,
    color: token.colorText, fontSize: 13,
  }}>
    {requests.map(request => <ToolApproval key={request.id} request={request} hidden={hiddenIds.has(request.id)} setHidden={setHidden} />)}
  </section>;
}
