'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import s from './TranslationBanner.module.css';

const GITHUB_CONTENT_BASE =
  'https://github.com/kb-labs-team/kb-labs/new/master/sites/web/apps/docs/content/ru';

type Props = {
  slug: string[];
  variant?: 'missing' | 'outdated';
};

export function TranslationBanner({ slug, variant = 'missing' }: Props) {
  const t = useTranslations('banner');
  const slugPath = slug.join('/');

  if (variant === 'outdated') {
    return (
      <div className={s.root} role="note">
        <span className={s.icon} aria-hidden="true">↻</span>
        <span className={s.text}>{t('outdatedText')}</span>
        <Link href={`/en/${slugPath}`} className={s.cta}>
          {t('outdatedCta')}
        </Link>
      </div>
    );
  }

  const fileUrl = `${GITHUB_CONTENT_BASE}/${slugPath}.mdx`;

  return (
    <div className={s.root} role="note">
      <span className={s.icon} aria-hidden="true">🌐</span>
      <span className={s.text}>{t('text')}</span>
      <a href={fileUrl} className={s.cta} target="_blank" rel="noopener noreferrer">
        {t('cta')}
      </a>
    </div>
  );
}
