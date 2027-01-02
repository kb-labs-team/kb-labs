'use client';

import React, { useRef, useState, type ComponentPropsWithoutRef } from 'react';
import { Check, Copy } from 'lucide-react';
import { useTranslations } from 'next-intl';
import s from './CodeBlock.module.css';

type PreProps = Omit<ComponentPropsWithoutRef<'pre'>, 'title'> & {
  title?: string;
  'data-language'?: string;
  'data-theme'?: string;
};

const LANGUAGE_LABELS: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TSX',
  js: 'JavaScript',
  jsx: 'JSX',
  json: 'JSON',
  yaml: 'YAML',
  yml: 'YAML',
  bash: 'Bash',
  sh: 'Shell',
  shell: 'Shell',
  zsh: 'Zsh',
  md: 'Markdown',
  mdx: 'MDX',
  css: 'CSS',
  html: 'HTML',
  go: 'Go',
  rust: 'Rust',
  py: 'Python',
  python: 'Python',
  sql: 'SQL',
  toml: 'TOML',
  dockerfile: 'Dockerfile',
  plaintext: '',
  text: '',
};

export function CodeBlock(props: PreProps) {
  const { children, className, title, ...rest } = props;
  const lang = props['data-language'];
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const t = useTranslations('actions');

  // Inline code (single backticks) is wrapped in <code> directly, not <pre>.
  // Only style/extend block-level <pre>.
  const onCopy = async () => {
    const text = ref.current?.innerText ?? '';
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  const label = lang ? LANGUAGE_LABELS[lang] ?? lang.toUpperCase() : '';

  return (
    <div className={s.wrapper}>
      <div className={s.toolbar}>
        <div className={s.meta}>
          {title && <span className={s.title}>{title}</span>}
          {label && <span className={title ? s.langBadge : s.lang}>{label}</span>}
        </div>
        <button
          type="button"
          className={s.copyBtn}
          onClick={onCopy}
          aria-label={copied ? t('copiedCode') : t('copyCode')}
        >
          {copied ? (
            <Check size={14} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
          )}
          <span>{copied ? t('copiedCode') : t('copyCode')}</span>
        </button>
      </div>
      <pre ref={ref} className={`${s.pre} ${className ?? ''}`} {...rest}>
        {children as React.ReactNode}
      </pre>
    </div>
  );
}
