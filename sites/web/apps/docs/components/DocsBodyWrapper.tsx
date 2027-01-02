'use client';

import { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import s from './DocsLayout.module.css';

type DocsDrawerContextValue = {
  open: boolean;
  toggle: () => void;
  close: () => void;
};

const DocsDrawerContext = createContext<DocsDrawerContextValue | null>(null);

export function useDocsDrawer() {
  return useContext(DocsDrawerContext);
}

export function DocsDrawerProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();

  useEffect(() => {
    document.body.style.overflow = open ? 'hidden' : '';
    return () => {
      document.body.style.overflow = '';
    };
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
  const value = useMemo(() => ({ open, toggle, close }), [open, toggle, close]);

  return (
    <DocsDrawerContext.Provider value={value}>
      {children}
    </DocsDrawerContext.Provider>
  );
}

type Props = {
  sidebar: ReactNode;
  toc: ReactNode;
  hasToc?: boolean;
  children: ReactNode;
};

export function DocsBodyWrapper({ sidebar, toc, hasToc = true, children }: Props) {
  const drawer = useDocsDrawer();
  const open = drawer?.open ?? false;
  const close = drawer?.close ?? (() => {});

  return (
    <>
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
