import { useCallback, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';

export type InspectorTab = 'changes' | 'plan' | 'runs' | 'context';

const VALID_TABS = new Set<string>(['changes', 'plan', 'runs', 'context']);

export function parseInspectorTab(value: string | null): InspectorTab | null {
  if (!value) { return null; }
  return VALID_TABS.has(value) ? (value as InspectorTab) : null;
}

/**
 * URL-synced Right Inspector state (`?inspector=changes|plan|runs|context`, `S-484.2`).
 * Clears cleanly when switching sessions if not explicitly set for the target session (`S-484.7`).
 */
export function useAgentInspector() {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = parseInspectorTab(searchParams.get('inspector'));

  const openTab = useCallback((tab: InspectorTab) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('inspector', tab);
      return next;
    }, { replace: false });
  }, [setSearchParams]);

  const close = useCallback(() => {
    setSearchParams((prev) => {
      if (!prev.has('inspector')) { return prev; }
      const next = new URLSearchParams(prev);
      next.delete('inspector');
      return next;
    }, { replace: false });
  }, [setSearchParams]);

  const toggle = useCallback((fallbackTab: InspectorTab = 'changes') => {
    if (activeTab) { close(); }
    else { openTab(fallbackTab); }
  }, [activeTab, close, openTab]);

  // Keep invalid query param clean.
  useEffect(() => {
    const raw = searchParams.get('inspector');
    if (raw && !VALID_TABS.has(raw)) {
      close();
    }
  }, [searchParams, close]);

  return { activeTab, isOpen: activeTab !== null, openTab, close, toggle };
}
