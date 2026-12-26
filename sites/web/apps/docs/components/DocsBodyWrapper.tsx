'use client';

import { useState, useEffect, useCallback } from 'react';
import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import s from './DocsLayout.module.css';

type Props = {
  sidebar: ReactNode;
  toc: ReactNode;
  hasToc?: boolean;
  children: ReactNode;
};

export function DocsBodyWrapper({ sidebar, toc, hasToc = true, children }: Props) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();

  useEffect(() => {
    document.body.style.overflow = open ? 'hidden' : '';
    return () => { document.body.style.overflow = ''; };
  }, [open]);

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const toggle = useCallback(() => setOpen((v) => !v), []);
  const close = useCallback(() => setOpen(false), []);

  return (
    <>
      <button
        type="button"
        className={s.hamburger}
        onClick={toggle}
        aria-label={open ? 'Close navigation menu' : 'Open navigation menu'}
        aria-expanded={open}
      >
        <span className={`${s.bar} ${open ? s.barOpen1 : ''}`} />
        <span className={`${s.bar} ${open ? s.barOpen2 : ''}`} />
        <span className={`${s.bar} ${open ? s.barOpen3 : ''}`} />
      </button>

      <div className={`${s.body}${!hasToc ? ` ${s.bodyNoToc}` : ''}`}>
        <aside className={`${s.sidebar}${open ? ` ${s.sidebarOpen}` : ''}`} aria-hidden={undefined}>
          {sidebar}
        </aside>

        <main className={s.content}>
          {children}
        </main>

        {hasToc && (
          <aside className={s.toc}>
            {toc}
          </aside>
        )}
      </div>

      {open && (
        <div
          className={s.overlay}
          onClick={close}
          aria-hidden="true"
        />
      )}
    </>
  );
}
