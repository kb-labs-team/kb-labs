'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { NavGroup } from '@/nav.config';
import s from './DocsSidebar.module.css';

type DocsSidebarProps = {
  nav: NavGroup[];
};

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      className={`${s.chevron}${open ? ` ${s.chevronOpen}` : ''}`}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5.5 6.5L8 9l2.5-2.5" />
    </svg>
  );
}

function itemContainsPath(item: NavGroup['items'][number], pathname: string): boolean {
  const isRootLocale = item.href === '/en' || item.href === '/ru';
  return pathname === item.href
    || (!isRootLocale && pathname.startsWith(item.href + '/'))
    || item.children?.some((child) => itemContainsPath(child, pathname)) === true;
}

function NavTreeItem({ item, pathname }: { item: NavGroup['items'][number]; pathname: string }) {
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
            aria-label={`${open ? 'Collapse' : 'Expand'} ${item.label}`}
            aria-expanded={open}
          >
            <ChevronIcon open={open} />
          </button>
        )}
      </div>
      {hasChildren && open && (
        <ul className={s.subItems}>
          {item.children?.map((child) => (
            <NavTreeItem key={child.href} item={child} pathname={pathname} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function DocsSidebar({ nav }: DocsSidebarProps) {
  const pathname = usePathname();

  return (
    <nav className={s.sidebar} aria-label="Documentation navigation">
      {nav.map((group) => (
        <div key={group.title} className={s.group}>
          <div className={s.groupTitle}>{group.title}</div>
          <ul className={s.groupItems}>
            {group.items.map((item) => (
              <NavTreeItem key={item.href} item={item} pathname={pathname} />
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}
