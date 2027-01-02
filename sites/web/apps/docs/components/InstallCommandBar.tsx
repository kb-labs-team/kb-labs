'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Copy } from 'lucide-react';
import s from './DocsHome.module.css';

const INSTALL_CMD = 'curl -fsSL https://kblabs.ru/install.sh | sh && kb-create';

export function InstallCommandBar() {
  const t = useTranslations('actions');
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(INSTALL_CMD);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors in restricted contexts
    }
  };

  return (
    <div className={s.installBar}>
      <div className={s.installCmdWrap}>
        <span className={s.installPrompt} aria-hidden="true">$</span>
        <code className={s.installCmd}>{INSTALL_CMD}</code>
      </div>
      <button
        type="button"
        className={s.installCopyBtn}
        onClick={onCopy}
        aria-label={copied ? t('copiedCode') : t('copyCode')}
        title={copied ? t('copiedCode') : t('copyCode')}
      >
        {copied ? (
          <Check size={14} strokeWidth={1.75} aria-hidden="true" />
        ) : (
          <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
        )}
        <span>{copied ? t('copiedCode') : t('copyCode')}</span>
      </button>
    </div>
  );
}
