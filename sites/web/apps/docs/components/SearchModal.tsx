'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import Fuse from 'fuse.js';
import type { SearchRecord } from '@/app/api/search-index/route';
import { isSafeRelativeSlug, splitHighlightedSegments } from '@/lib/search-safety';
import s from './SearchModal.module.css';

type Props = {
  onClose: () => void;
  locale: string;
};

type Result = {
  item: SearchRecord;
  matches?: readonly { key?: string; value?: string; indices: readonly [number, number][] }[];
};

const indexCache: Record<string, SearchRecord[]> = {};

function renderHighlighted(text: string, query: string) {
  return splitHighlightedSegments(text, query).map((seg, idx) =>
    seg.match ? <mark key={idx}>{seg.text}</mark> : seg.text,
  );
}

export function SearchModal({ onClose, locale }: Props) {
  const router = useRouter();
  const t = useTranslations('search');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Result[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const fuseRef = useRef<Fuse<SearchRecord> | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const queryRef = useRef('');

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const search = useCallback((q: string) => {
    if (!fuseRef.current || !q.trim()) {
      setResults([]);
      setActiveIdx(0);
      return;
    }
    const raw = fuseRef.current.search(q, { limit: 10 });
    setResults(raw as Result[]);
    setActiveIdx(0);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const cached = indexCache[locale];
    setLoading(true);
    setLoadError(false);

    const loadIndex = cached
      ? Promise.resolve(cached)
      : fetch(`/api/search-index?locale=${encodeURIComponent(locale)}`).then((response) => {
          if (!response.ok) throw new Error(`Search index request failed (${response.status})`);
          return response.json() as Promise<SearchRecord[]>;
        });

    loadIndex
      .then((data) => {
        if (!Array.isArray(data)) throw new Error('Search index response is invalid');
        indexCache[locale] = data;
        fuseRef.current = buildFuse(data);
        if (!cancelled) search(queryRef.current);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [locale, search]);

  const onQueryChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const q = e.target.value;
    queryRef.current = q;
    setQuery(q);
    search(q);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => Math.min(i + 1, results.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter' && results[activeIdx]) {
      const target = results[activeIdx].item.slug;
      onClose();
      if (isSafeRelativeSlug(target)) {
        router.push(target);
      }
    }
  };

  const excerpt = (body: string, q: string): string => {
    const cleaned = body.replace(/@demoArgs[\s\S]*$/i, '').replace(/(-{3,}\s*)+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!q.trim()) return cleaned.slice(0, 120);
    const idx = cleaned.toLowerCase().indexOf(q.toLowerCase());
    if (idx === -1) return cleaned.slice(0, 120);
    const start = Math.max(0, idx - 40);
    const end = Math.min(cleaned.length, idx + 100);
    const pre = start > 0 ? '…' : '';
    const post = end < cleaned.length ? '…' : '';
    return pre + cleaned.slice(start, end) + post;
  };

  return (
    <>
      <div className={s.backdrop} onClick={onClose} aria-hidden="true" />

      <div className={s.modal} role="dialog" aria-modal="true" aria-label={t('ariaLabel')}>
        <div className={s.inputWrap}>
          <svg className={s.searchIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <circle cx="6.5" cy="6.5" r="4.5" />
            <path d="M10.5 10.5L14 14" strokeLinecap="round" />
          </svg>
          <input
            ref={inputRef}
            className={s.input}
            type="search"
            placeholder={t('placeholder')}
            value={query}
            onChange={onQueryChange}
            onKeyDown={onKeyDown}
            autoComplete="off"
            spellCheck={false}
          />
          <button type="button" className={s.escKbd} onClick={onClose}>Esc</button>
        </div>

        <div className={s.results}>
          {loading && <p className={s.hint}>{t('loading')}</p>}

          {!loading && loadError && <p className={s.hint}>{t('error')}</p>}

          {!loading && !loadError && query && results.length === 0 && (
            <p className={s.hint}>{t('noResults', { query })}</p>
          )}

          {!loading && !loadError && !query && (
            <p className={s.hint}>{t('emptyHint')}</p>
          )}

          {results.map((r, i) => (
            <Link
              key={r.item.slug}
              href={isSafeRelativeSlug(r.item.slug) ? r.item.slug : '#'}
              className={`${s.result} ${i === activeIdx ? s.resultActive : ''}`}
              onClick={onClose}
              onMouseEnter={() => setActiveIdx(i)}
            >
              <span className={s.resultTitle}>
                {renderHighlighted(r.item.title, query)}
              </span>
              {r.item.description && (
                <span className={s.resultDesc}>
                  {renderHighlighted(r.item.description.replace(/@demoArgs[\s\S]*$/i, '').trim(), query)}
                </span>
              )}
              <span className={s.resultBody}>
                {renderHighlighted(excerpt(r.item.body, query), query)}
              </span>
              <span className={s.resultSlug}>{r.item.slug}</span>
            </Link>
          ))}
        </div>

        <div className={s.footer}>
          <span className={s.footerItem}><kbd>↑↓</kbd> {t('footerNav')}</span>
          <span className={s.footerItem}><kbd>↵</kbd> {t('footerOpen')}</span>
          <span className={s.footerItem}><kbd>Esc</kbd> {t('footerClose')}</span>
        </div>
      </div>
    </>
  );
}

function buildFuse(data: SearchRecord[]) {
  return new Fuse(data, {
    keys: [
      { name: 'title', weight: 3 },
      { name: 'description', weight: 2 },
      { name: 'body', weight: 1 },
    ],
    threshold: 0.35,
    includeMatches: true,
    ignoreLocation: true,
    minMatchCharLength: 2,
  });
}
