'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, X } from 'lucide-react';
import { useRuntimeConfig } from '@/components/RuntimeConfigProvider';

interface Props {
  locale: string;
}

const DISMISS_PREFIX = 'kb_announcement_dismissed:';

export function AnnouncementBar({ locale }: Props) {
  const { announcement } = useRuntimeConfig();
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!announcement.enabled || !announcement.id) return;
    try {
      setDismissed(sessionStorage.getItem(`${DISMISS_PREFIX}${announcement.id}`) === '1');
    } catch {
      setDismissed(false);
    }
  }, [announcement.enabled, announcement.id]);

  if (!announcement.enabled || dismissed) return null;

  const lang = locale === 'ru' ? 'ru' : 'en';
  const text = announcement.text[lang];
  const ctaLabel = announcement.ctaLabel[lang];
  const href = announcement.href.replace('{locale}', lang);

  const dismiss = () => {
    setDismissed(true);
    try {
      sessionStorage.setItem(`${DISMISS_PREFIX}${announcement.id}`, '1');
    } catch {}
  };

  return (
    <div
      className="relative z-40 border-b border-line bg-surface/95 text-xs text-kb-text backdrop-blur-sm"
      role="region"
      aria-label="Announcement"
    >
      <div className="mx-auto flex max-w-7xl items-center justify-center gap-x-3 gap-y-1 px-4 py-2 pr-10 text-center">
        {announcement.badge && (
          <span className="shrink-0 rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 font-mono text-[0.62rem] font-semibold uppercase tracking-wider text-accent">
            {announcement.badge}
          </span>
        )}
        <span className="text-kb-text/90">{text}</span>
        {ctaLabel && href && (
          announcement.external ? (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              data-analytics="announcement_cta"
              data-analytics-meta={announcement.id}
              className="inline-flex shrink-0 items-center gap-1 font-medium text-accent hover:underline underline-offset-4"
            >
              {ctaLabel}
              <ArrowRight className="size-3" />
            </a>
          ) : (
            <Link
              href={href}
              data-analytics="announcement_cta"
              data-analytics-meta={announcement.id}
              className="inline-flex shrink-0 items-center gap-1 font-medium text-accent hover:underline underline-offset-4"
            >
              {ctaLabel}
              <ArrowRight className="size-3" />
            </Link>
          )
        )}
      </div>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss announcement"
        className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted/60 transition-colors hover:bg-bg hover:text-kb-text"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}
