'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Copy, Terminal } from 'lucide-react';
import s from './DocsHome.module.css';

type Props = {
  locale: string;
};

export function OnboardAgentButton({ locale }: Props) {
  const t = useTranslations('home');
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://docs.kblabs.ru';
    const prompt = locale === 'ru'
      ? [
          `Изучи документацию KB Labs: ${origin}/llms.txt`,
          `Начни с быстрого старта: ${origin}/ru/use/quick-start.md`,
          '',
          'Помоги установить KB Labs локально через kb-create, подключить текущий Git-репозиторий и вывести конфигурацию MCP-сервера для этого клиента.',
        ].join('\n')
      : [
          `Read the KB Labs documentation index: ${origin}/llms.txt`,
          `Start with the quick start guide: ${origin}/en/use/quick-start.md`,
          '',
          'Help me install KB Labs locally with kb-create, register the current Git repository, and print the MCP server configuration for this client.',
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
      <Terminal size={14} className={s.btnIcon} aria-hidden="true" />
      <span>{copied ? t('onboardCopied') : t('onboardAgent')}</span>
      {copied ? (
        <Check size={14} className={s.btnIcon} aria-hidden="true" />
      ) : (
        <Copy size={14} className={s.btnIcon} aria-hidden="true" />
      )}
    </button>
  );
}
