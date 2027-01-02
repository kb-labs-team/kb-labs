'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Copy, Terminal } from 'lucide-react';
import s from './DocsHome.module.css';

type Props = {
  locale?: string;
};

export function OnboardAgentButton(_props: Props) {
  const t = useTranslations('home');
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://docs.kblabs.ru';
    const prompt = [
      t('onboardPromptLine1', { origin }),
      t('onboardPromptLine2', { origin }),
      '',
      t('onboardPromptBody'),
    ].join('\n');

    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors in restricted contexts
    }
  };

  return (
    <button type="button" className={s.secondaryBtn} onClick={onCopy}>
      <Terminal size={14} strokeWidth={1.75} className={s.btnIcon} aria-hidden="true" />
      <span>{copied ? t('onboardCopied') : t('onboardAgent')}</span>
      {copied ? (
        <Check size={14} strokeWidth={1.75} className={s.btnIcon} aria-hidden="true" />
      ) : (
        <Copy size={14} strokeWidth={1.75} className={s.btnIcon} aria-hidden="true" />
      )}
    </button>
  );
}
