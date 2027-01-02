'use client';

import React, { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Bot, Check, Copy } from 'lucide-react';
import s from './AgentTask.module.css';

type AgentTaskProps = {
  title: string;
  verify?: string;
  children: React.ReactNode;
};

export function AgentTask({ title, verify, children }: AgentTaskProps) {
  const t = useTranslations('actions');
  const bodyRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    const bodyText = bodyRef.current?.innerText?.trim() ?? '';
    const pageUrl = typeof window !== 'undefined' ? `${window.location.origin}${window.location.pathname}.md` : '';
    const parts = [
      `# ${title}`,
      '',
      pageUrl ? `Reference doc: ${pageUrl}` : '',
      pageUrl ? '' : null,
      bodyText,
      verify ? `\n${t('verifyLabel')}: \`${verify}\`` : '',
    ].filter((part): part is string => part !== null);

    try {
      await navigator.clipboard.writeText(parts.join('\n').trim());
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors in restricted contexts
    }
  };

  return (
    <section className={s.card} aria-label={t('agentLabel')}>
      <div className={s.header}>
        <div className={s.titleGroup}>
          <Bot size={14} strokeWidth={1.75} className={s.icon} aria-hidden="true" />
          <span className={s.badge}>{t('agentLabel')}</span>
          <strong className={s.title}>{title}</strong>
        </div>
        <button type="button" className={s.copyBtn} onClick={onCopy}>
          {copied ? (
            <Check size={14} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
          )}
          <span>{copied ? t('copiedPrompt') : t('copyPrompt')}</span>
        </button>
      </div>
      <div ref={bodyRef} className={s.body}>
        {children}
      </div>
      {verify && (
        <div className={s.verify}>
          <span className={s.verifyLabel}>{t('verifyLabel')}:</span>
          <code className={s.verifyCode}>{verify}</code>
        </div>
      )}
    </section>
  );
}
