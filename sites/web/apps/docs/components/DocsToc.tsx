'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowUpRight, FileText, Terminal } from 'lucide-react';
import s from './DocsToc.module.css';

export type TocItem = {
  id: string;
  text: string;
  level: 2 | 3;
};

type Props = {
  items: TocItem[];
  mdHref?: string;
  editUrl?: string;
};

export function DocsToc({ items, mdHref, editUrl }: Props) {
  const t = useTranslations('page');
  const [activeId, setActiveId] = useState<string>('');
  const observerRef = useRef<IntersectionObserver | null>(null);

  useEffect(() => {
    if (items.length === 0) return;

    const headingEls = items
      .map(({ id }) => document.getElementById(id))
      .filter(Boolean) as HTMLElement[];

    observerRef.current?.disconnect();

    observerRef.current = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setActiveId(entry.target.id);
            break;
          }
        }
      },
      { rootMargin: '-60px 0px -60% 0px', threshold: 0 }
    );

    for (const el of headingEls) observerRef.current.observe(el);

    return () => observerRef.current?.disconnect();
  }, [items]);

  const hasUtilities = Boolean(mdHref || editUrl);
  if (items.length === 0 && !hasUtilities) return null;

  return (
    <nav className={s.toc} aria-label={t('onThisPage')}>
      {items.length > 0 && (
        <>
          <span className={s.title}>{t('onThisPage')}</span>
          <ul className={s.list}>
            {items.map((item) => (
              <li key={item.id} className={item.level === 3 ? s.itemL3 : ''}>
                <a
                  href={`#${item.id}`}
                  className={`${s.link}${activeId === item.id ? ` ${s.linkActive}` : ''}`}
                >
                  {item.text}
                </a>
              </li>
            ))}
          </ul>
        </>
      )}

      {hasUtilities && (
        <div className={`${s.utilities}${items.length === 0 ? ` ${s.utilitiesTop}` : ''}`}>
          {mdHref && (
            <a href={mdHref} className={s.utilityLink} target="_blank" rel="noopener noreferrer">
              <FileText size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{t('viewMarkdown')}</span>
            </a>
          )}
          <a href="/mcp" className={s.utilityLink} target="_blank" rel="noopener noreferrer">
            <Terminal size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{t('docsMcp')}</span>
          </a>
          {editUrl && (
            <a href={editUrl} className={s.utilityLink} target="_blank" rel="noopener noreferrer">
              <ArrowUpRight size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{t('editOnGithub')}</span>
            </a>
          )}
        </div>
      )}
    </nav>
  );
}
