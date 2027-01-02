import React from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import s from './ContextPassport.module.css';

export type ContextPassportProps = {
  appliesTo?: string;
  role?: string;
  apiKey?: string;
  prerequisites?: string;
};

function isSafeInternalPath(candidate: string | undefined): candidate is string {
  return Boolean(candidate && candidate.startsWith('/') && !candidate.startsWith('//'));
}

function parsePrerequisites(raw: string): Array<{ label: string; href?: string }> {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((entry) => {
      const match = entry.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
      const parenHref = match?.[2]?.trim();
      if (match && isSafeInternalPath(parenHref)) {
        return { label: match[1]!.trim(), href: parenHref };
      }
      const pipeParts = entry.split('|').map((p) => p.trim());
      if (pipeParts.length === 2 && isSafeInternalPath(pipeParts[1])) {
        return { label: pipeParts[0]!, href: pipeParts[1] };
      }
      return { label: entry };
    });
}

export function ContextPassport({
  appliesTo,
  role,
  apiKey,
  prerequisites,
}: ContextPassportProps) {
  const t = useTranslations('contextPassport');
  const entries: React.ReactNode[] = [];

  if (appliesTo) {
    entries.push(
      <span key="applies" className={s.item}>
        <span className={s.label}>{t('appliesTo')}</span>
        <span className={s.value}>{appliesTo}</span>
      </span>,
    );
  }

  if (role) {
    entries.push(
      <span key="role" className={s.item}>
        <span className={s.label}>{t('role')}</span>
        <code className={s.codePill}>{role}</code>
      </span>,
    );
  }

  if (apiKey) {
    entries.push(
      <span key="apikey" className={s.item}>
        <span className={s.label}>{t('apiKey')}</span>
        <span className={s.value}>{apiKey}</span>
      </span>,
    );
  }

  if (prerequisites) {
    const parsed = parsePrerequisites(prerequisites);
    if (parsed.length > 0) {
      entries.push(
        <span key="prereq" className={s.item}>
          <span className={s.label}>{t('prerequisites')}</span>
          {parsed.map((p, idx) => (
            <React.Fragment key={`${p.label}-${idx}`}>
              {idx > 0 && <span className={s.comma} aria-hidden="true">,</span>}
              {p.href ? (
                <Link href={p.href} className={s.prereqLink}>
                  {p.label}
                </Link>
              ) : (
                <span className={s.value}>{p.label}</span>
              )}
            </React.Fragment>
          ))}
        </span>,
      );
    }
  }

  if (entries.length === 0) return null;

  return (
    <div className={s.passport} role="region" aria-label={t('ariaLabel')}>
      {entries}
    </div>
  );
}

export function Details({
  summary,
  children,
}: {
  summary: string;
  children: React.ReactNode;
}) {
  return (
    <details className={s.details}>
      <summary className={s.summary}>
        <span>{summary}</span>
        <span className={s.chevron} aria-hidden="true">▸</span>
      </summary>
      <div className={s.detailsBody}>{children}</div>
    </details>
  );
}
