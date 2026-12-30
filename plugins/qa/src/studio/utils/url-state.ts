import { useCallback, useEffect, useMemo, useReducer } from 'react';
import { useNavigation } from '@kb-labs/sdk/studio';
import type { QACatalogDefaultScope } from '../../contracts/index.js';

export type QATabKey = 'overview' | 'cases' | 'runs' | 'review';
export type QACasesSliceKey = 'all' | 'blockers' | 'outside-release' | 'unmapped';

export interface QAUrlState {
  view: 'workspace' | 'settings';
  tab: QATabKey;
  scope?: QACatalogDefaultScope;
  slice: QACasesSliceKey;
  module: string;
  status: string;
  q: string;
  caseId: string;
  runId: string;
  proposalId: string;
}

export type QAUrlPatch = Partial<{
  view: 'settings' | null;
  tab: QATabKey | null;
  scope: QACatalogDefaultScope | null;
  slice: QACasesSliceKey | null;
  module: string | null;
  status: string | null;
  q: string | null;
  case: string | null;
  run: string | null;
  proposal: string | null;
}>;

function readWindowSearch(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  return window.location.search ?? '';
}

function parseQAUrlState(rawSearch: string): QAUrlState {
  const params = new URLSearchParams(rawSearch);
  const rawView = params.get('view');
  const rawTab = params.get('tab');
  const rawScope = params.get('scope');
  const rawSlice = params.get('slice');

  const tab: QATabKey =
    rawTab === 'cases' || rawTab === 'runs' || rawTab === 'review' ? rawTab : 'overview';

  const scope: QACatalogDefaultScope | undefined =
    rawScope === 'release' || rawScope === 'all' ? rawScope : undefined;

  const slice: QACasesSliceKey =
    rawSlice === 'blockers' || rawSlice === 'outside-release' || rawSlice === 'unmapped'
      ? rawSlice
      : 'all';

  return {
    view: rawView === 'settings' ? 'settings' : 'workspace',
    tab,
    ...(scope ? { scope } : {}),
    slice,
    module: params.get('module') ?? '',
    status: params.get('status') ?? '',
    q: params.get('q') ?? '',
    caseId: params.get('case') ?? '',
    runId: params.get('run') ?? '',
    proposalId: params.get('proposal') ?? '',
  };
}

/**
 * Synchronizes `/p/qa` query parameters (`view`, `tab`, `scope`, `slice`,
 * `module`, `status`, `q`, `case`, `run`, `proposal`) through Studio's shared
 * `useNavigation()` router hook without importing `react-router-dom` directly.
 */
export function useQAUrlState(): {
  state: QAUrlState;
  updateUrl: (patch: QAUrlPatch) => void;
} {
  const { navigate, currentPath } = useNavigation();
  const [, forceUpdate] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }
    const handlePopState = () => {
      forceUpdate();
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, []);

  // Re-evaluated whenever React Router triggers re-render via useNavigation() or popstate fires.
  const rawSearch = readWindowSearch();
  const state = useMemo(() => parseQAUrlState(rawSearch), [rawSearch]);

  const updateUrl = useCallback(
    (patch: QAUrlPatch) => {
      const next = new URLSearchParams(readWindowSearch());
      const entries = Object.entries(patch) as Array<[keyof QAUrlPatch, string | null | undefined]>;
      for (const [key, val] of entries) {
        if (
          val === null ||
          val === undefined ||
          val === '' ||
          (key === 'tab' && val === 'overview') ||
          (key === 'slice' && val === 'all')
        ) {
          next.delete(key);
        } else {
          next.set(key, val);
        }
      }
      const qs = next.toString();
      const target = `${currentPath}${qs ? `?${qs}` : ''}`;
      navigate(target);
      forceUpdate();
    },
    [currentPath, navigate],
  );

  return { state, updateUrl };
}
