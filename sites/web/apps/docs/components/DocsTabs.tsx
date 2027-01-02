'use client';

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import s from './DocsTabs.module.css';

const SYNC_EVENT = 'kb-docs-tabs-sync';

export interface TabProps {
  label: string;
  children: React.ReactNode;
}

export function Tab({ children }: TabProps) {
  return <>{children}</>;
}

export interface TabsProps {
  syncKey?: string;
  defaultIndex?: number;
  children: React.ReactNode;
}

function getTabItems(children: React.ReactNode): Array<{ label: string; node: React.ReactElement<TabProps> }> {
  const items: Array<{ label: string; node: React.ReactElement<TabProps> }> = [];
  React.Children.forEach(children, (child) => {
    if (React.isValidElement<TabProps>(child) && typeof child.props.label === 'string') {
      items.push({ label: child.props.label, node: child });
    }
  });
  return items;
}

export function Tabs({ syncKey, defaultIndex = 0, children }: TabsProps) {
  const baseId = useId();
  const items = useMemo(() => getTabItems(children), [children]);
  const safeDefault = Math.min(Math.max(defaultIndex, 0), Math.max(items.length - 1, 0));
  const [activeIndex, setActiveIndex] = useState(safeDefault);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);

  const updateScrollHint = useCallback(() => {
    const el = barRef.current;
    if (!el) return;
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
  }, []);

  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    updateScrollHint();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateScrollHint) : null;
    ro?.observe(el);
    window.addEventListener('resize', updateScrollHint);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', updateScrollHint);
    };
  }, [updateScrollHint, items.length]);

  useEffect(() => {
    if (!syncKey || items.length === 0) return;
    const storageKey = `kb-docs-tabs:${syncKey}`;

    try {
      const saved = window.localStorage.getItem(storageKey);
      if (saved) {
        const idx = items.findIndex((item) => item.label === saved);
        if (idx >= 0) setActiveIndex(idx);
      }
    } catch {
      // ignore storage errors
    }

    const onSync = (event: Event) => {
      const detail = (event as CustomEvent<{ key: string; label: string }>).detail;
      if (!detail || detail.key !== syncKey) return;
      const idx = items.findIndex((item) => item.label === detail.label);
      if (idx >= 0) setActiveIndex(idx);
    };

    window.addEventListener(SYNC_EVENT, onSync);
    return () => window.removeEventListener(SYNC_EVENT, onSync);
  }, [syncKey, items]);

  if (items.length === 0) return null;

  const selectIndex = (nextIdx: number) => {
    setActiveIndex(nextIdx);
    const label = items[nextIdx]?.label;
    if (!syncKey || !label) return;
    try {
      window.localStorage.setItem(`kb-docs-tabs:${syncKey}`, label);
    } catch {
      // ignore storage errors
    }
    window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: { key: syncKey, label } }));
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const nextIdx = (activeIndex + delta + items.length) % items.length;
    selectIndex(nextIdx);
    const btn = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIdx];
    btn?.focus();
  };

  const current = items[activeIndex] ?? items[0]!;

  return (
    <div className={s.root}>
      <div className={`${s.barWrap}${canScrollRight ? ` ${s.barWrapFade}` : ''}`}>
        <div ref={barRef} className={s.bar} role="tablist" onKeyDown={onKeyDown} onScroll={updateScrollHint}>
          {items.map((item, idx) => {
            const isActive = idx === activeIndex;
            return (
              <button
                key={item.label}
                id={`${baseId}-tab-${idx}`}
                type="button"
                role="tab"
                aria-selected={isActive}
                aria-controls={`${baseId}-panel-${idx}`}
                tabIndex={isActive ? 0 : -1}
                className={`${s.tab}${isActive ? ` ${s.tabActive}` : ''}`}
                onClick={() => selectIndex(idx)}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </div>
      <div
        id={`${baseId}-panel-${activeIndex}`}
        role="tabpanel"
        aria-labelledby={`${baseId}-tab-${activeIndex}`}
        className={s.panel}
      >
        {current.node.props.children}
      </div>
    </div>
  );
}
