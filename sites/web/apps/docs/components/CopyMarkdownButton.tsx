'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Copy } from 'lucide-react';
import s from './CopyMarkdownButton.module.css';

type Props = {
  locale: string;
  urlSlug: string;
};

export function CopyMarkdownButton({ locale, urlSlug }: Props) {
  const t = useTranslations('actions');
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(false);

  const label = copied ? t('copiedMarkdown') : t('copyPageMarkdown');

  const onCopy = async () => {
    if (loading) return;
    setLoading(true);
    try {
      const res = await fetch(`/api/markdown?locale=${encodeURIComponent(locale)}&slug=${encodeURIComponent(urlSlug)}`);
      if (!res.ok) return;
      const text = await res.text();
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore network/clipboard failures
    } finally {
      setLoading(false);
    }
  };

  return (
    <button
      type="button"
      className={s.btn}
      onClick={onCopy}
      disabled={loading}
      title={label}
      aria-label={label}
    >
      {copied ? (
        <Check size={16} strokeWidth={1.75} aria-hidden="true" />
      ) : (
        <Copy size={16} strokeWidth={1.75} aria-hidden="true" />
      )}
    </button>
  );
}
