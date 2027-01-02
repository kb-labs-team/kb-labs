'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ArrowUpRight, ChevronDown } from 'lucide-react';
import type { NavGroup } from '@/nav.config';
import s from './DocsSidebar.module.css';

type DocsSidebarProps = {
  nav: NavGroup[];
};

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <ChevronDown
      size={14}
      strokeWidth={1.75}
      className={`${s.chevron}${open ? ` ${s.chevronOpen}` : ''}`}
      aria-hidden="true"
    />
  );
}

function itemContainsPath(item: NavGroup['items'][number], pathname: string): boolean {
  const isRootLocale = item.href === '/en' || item.href === '/ru';
  return pathname === item.href
    || (!isRootLocale && pathname.startsWith(item.href + '/'))
    || item.children?.some((child) => itemContainsPath(child, pathname)) === true;
}

function NavTreeItem({
  item,
  pathname,
  expandLabel,
  collapseLabel,
}: {
  item: NavGroup['items'][number];
  pathname: string;
  expandLabel: (label: string) => string;
  collapseLabel: (label: string) => string;
}) {
  const active = pathname === item.href;
  const hasChildren = (item.children?.length ?? 0) > 0;
  const containsActive = itemContainsPath(item, pathname);
  const [open, setOpen] = useState(containsActive);

  useEffect(() => {
    if (containsActive) setOpen(true);
  }, [containsActive]);

  return (
    <li>
      <div className={hasChildren ? s.itemRow : undefined}>
        <Link
          href={item.href}
          className={`${s.item}${active ? ` ${s.itemActive}` : ''}`}
          aria-current={active ? 'page' : undefined}
        >
          <span className={s.itemLabel}>{item.label}</span>
          {item.untranslated && <span className={s.untranslatedTag}>EN</span>}
        </Link>
        {hasChildren && (
          <button
            type="button"
            className={s.itemToggle}
            onClick={() => setOpen((value) => !value)}
            aria-label={open ? collapseLabel(item.label) : expandLabel(item.label)}
            aria-expanded={open}
          >
            <ChevronIcon open={open} />
          </button>
        )}
      </div>
      {hasChildren && open && (
        <ul className={s.subItems}>
          {item.children?.map((child) => (
            <NavTreeItem
              key={child.href}
              item={child}
              pathname={pathname}
              expandLabel={expandLabel}
              collapseLabel={collapseLabel}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export function DocsSidebar({ nav }: DocsSidebarProps) {
  const pathname = usePathname();
  const t = useTranslations('header');
  const expandLabel = (label: string) => t('expandSection', { label });
  const collapseLabel = (label: string) => t('collapseSection', { label });

  return (
    <nav className={s.sidebar} aria-label={t('navAria')}>
      {nav.map((group) => (
        <div key={group.title} className={s.group}>
          <div className={s.groupTitle}>{group.title}</div>
          <ul className={s.groupItems}>
            {group.items.map((item) => (
              <NavTreeItem
                key={item.href}
                item={item}
                pathname={pathname}
                expandLabel={expandLabel}
                collapseLabel={collapseLabel}
              />
            ))}
          </ul>
        </div>
      ))}
      <div className={s.mobileFooter}>
        <a
          className={s.mobileFooterLink}
          href="https://kblabs.ru"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span>kblabs.ru</span>
          <ArrowUpRight size={14} strokeWidth={1.75} aria-hidden="true" />
        </a>
        <a
          className={s.mobileFooterLink}
          href="https://github.com/kb-labs-team/kb-labs"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span>GitHub</span>
          <ArrowUpRight size={14} strokeWidth={1.75} aria-hidden="true" />
        </a>
      </div>
    </nav>
  );
}
