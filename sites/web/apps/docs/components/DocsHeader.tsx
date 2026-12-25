'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ArrowUpRight } from 'lucide-react';
import type { TabId } from '@/lib/resolved-docs';
import { SearchModal } from './SearchModal';
import { LocaleSwitcher } from './LocaleSwitcher';
import { ThemeToggle } from './ThemeToggle';
import s from './DocsHeader.module.css';

function BrandMark() {
  return (
    <svg className={s.brandMark} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <rect x="2" y="2" width="60" height="60" rx="15" fill="#0B1320" stroke="#1E293B" strokeWidth="2.5" />
      <path d="M27 12h10v6l-1.6 2.2v8c0 2.1.9 4.2 2.3 5.8l6 8.5c2.6 3.7.1 8.5-4.4 8.5H24.7c-4.5 0-7-4.8-4.4-8.5l6-8.5c1.4-1.6 2.3-3.7 2.3-5.8v-8L27 18z" fill="#EAF3FF" />
      <path d="M22.2 42.6c2-2.6 17.6-2.6 19.6 0l1.9 2.6c1.7 2.4-.1 5.8-3 5.8H23.3c-2.9 0-4.7-3.4-3-5.8z" fill="#3A82F6" />
      <circle cx="35.5" cy="45.6" r="1.6" fill="#BFDBFE" />
    </svg>
  );
}

function GithubIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg className={s.searchIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="6.5" cy="6.5" r="4.5" />
      <path d="M10.5 10.5L14 14" strokeLinecap="round" />
    </svg>
  );
}

type Props = {
  locale: string;
  slug: string[];
  activeTab?: TabId;
};

export function DocsHeader({ locale, slug }: Props) {
  const t = useTranslations('header');
  const [open, setOpen] = useState(false);

  const openSearch = useCallback(() => setOpen(true), []);
  const closeSearch = useCallback(() => setOpen(false), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <>
      <header className={s.header}>
        <div className={s.inner}>
          <Link href={`/${locale}`} className={s.brand}>
            <BrandMark />
            <span className={s.brandName}>KB Labs</span>
            <span className={s.brandSlash} aria-hidden="true">/</span>
            <span className={s.brandSection}>Docs</span>
          </Link>

          <div className={s.right}>
            <button
              className={s.search}
              onClick={openSearch}
              aria-label={`${t('search')} (${t('searchKbd')})`}
              type="button"
            >
              <SearchIcon />
              <span className={s.searchText}>{t('search')}</span>
              <kbd className={s.searchKbd}>{t('searchKbd')}</kbd>
            </button>

            <span className={s.divider} aria-hidden="true" />

            <a
              className={s.siteLink}
              href="https://kblabs.ru"
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>kblabs.ru</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </a>

            <span className={`${s.divider} ${s.dividerDesktop}`} aria-hidden="true" />

            <LocaleSwitcher locale={locale} slug={slug} />
            <ThemeToggle />
            <a
              className={s.iconBtn}
              href="https://github.com/kb-labs-team/kb-labs"
              target="_blank"
              rel="noreferrer"
              aria-label="GitHub"
              title="GitHub"
            >
              <GithubIcon />
            </a>
          </div>
        </div>
      </header>

      {open && <SearchModal onClose={closeSearch} locale={locale} />}
    </>
  );
}
