import * as React from 'react';
import {
  formatNumber,
  useNavigation,
  type SupportedStudioLocale,
} from '@kb-labs/sdk/studio';
import type {
  HotspotFilterKind,
  ProviderId,
  QualityWindow,
} from '../../contracts/index.js';
import type { TranslateFn } from './quality-i18n';

export {
  buildLocalizedFileSignals,
  getLocalizedProviderReason,
  getLocalizedStandardRationale,
  getLocalizedStandardTitle,
  getLocalizedViolationHint,
  getLocalizedViolationMessage,
  type TranslateFn,
} from './quality-i18n';

export type QualityTabKey =
  | 'overview'
  | 'architecture'
  | 'hotspots'
  | 'standards'
  | 'audit';
export type StandardsFilterKind = 'all' | 'breached' | 'under-ceiling' | 'enforced';
export type AuditScopeFilter = 'active' | 'baselined' | 'all';

export interface QualityUrlParams {
  view: 'settings' | null;
  tab: QualityTabKey;
  window: QualityWindow;
  zone: string | null;
  filter: string | null;
  file: string | null;
  standard: string | null;
  rule: string | null;
  q: string | null;
}

const VALID_WINDOWS = new Set<QualityWindow>(['7d', '30d', '90d']);
const VALID_TABS = new Set<QualityTabKey>([
  'overview',
  'architecture',
  'hotspots',
  'standards',
  'audit',
]);
const VALID_HOTSPOT_FILTERS = new Set<HotspotFilterKind>([
  'all',
  'overheating',
  'over-budget',
  'fastest-growing',
]);
const VALID_STANDARDS_FILTERS = new Set<StandardsFilterKind>([
  'all',
  'breached',
  'under-ceiling',
  'enforced',
]);
const VALID_AUDIT_FILTERS = new Set<AuditScopeFilter>([
  'active',
  'baselined',
  'all',
]);

function readNonEmptyParam(sp: URLSearchParams, key: string): string | null {
  const val = sp.get(key)?.trim();
  return val ? val : null;
}

export function parseQualitySearch(rawSearch: string): QualityUrlParams {
  const sp = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);
  const rawTab = sp.get('tab') as QualityTabKey | null;
  const rawWindow = sp.get('window') as QualityWindow | null;

  return {
    view: sp.get('view') === 'settings' ? 'settings' : null,
    tab: rawTab && VALID_TABS.has(rawTab) ? rawTab : 'overview',
    window: rawWindow && VALID_WINDOWS.has(rawWindow) ? rawWindow : '30d',
    zone: readNonEmptyParam(sp, 'zone'),
    filter: readNonEmptyParam(sp, 'filter'),
    file: readNonEmptyParam(sp, 'file'),
    standard: readNonEmptyParam(sp, 'standard'),
    rule: readNonEmptyParam(sp, 'rule'),
    q: readNonEmptyParam(sp, 'q'),
  };
}

export function buildQualitySearch(
  currentRawSearch: string,
  patch: Partial<Record<keyof QualityUrlParams, string | null | undefined>>,
): string {
  const sp = new URLSearchParams(
    currentRawSearch.startsWith('?') ? currentRawSearch.slice(1) : currentRawSearch,
  );

  for (const [key, val] of Object.entries(patch)) {
    if (val === null || val === undefined || val === '') {
      sp.delete(key);
    } else if (key === 'tab' && val === 'overview') {
      sp.delete('tab');
    } else if (key === 'window' && val === '30d' && !sp.has('window')) {
      sp.delete('window');
    } else {
      sp.set(key, val);
    }
  }

  const serialized = sp.toString();
  return serialized ? `?${serialized}` : '';
}

export function useQualityUrlState(initialSearch?: string) {
  const { navigate, currentPath } = useNavigation();
  const hasBrowserWindow =
    typeof window !== 'undefined' && typeof window.location?.search === 'string';

  const [searchState, setSearchState] = React.useState<string>(() => {
    if (initialSearch !== undefined) {
      return initialSearch;
    }
    return hasBrowserWindow ? window.location.search : '';
  });

  const searchRef = React.useRef<string>(searchState);
  searchRef.current = searchState;

  React.useEffect(() => {
    if (initialSearch !== undefined) {
      searchRef.current = initialSearch;
      setSearchState(initialSearch);
    }
  }, [initialSearch]);

  React.useEffect(() => {
    if (!hasBrowserWindow || initialSearch !== undefined) {
      return;
    }
    const syncFromWindow = () => {
      const winSearch = window.location.search;
      searchRef.current = winSearch;
      setSearchState(winSearch);
    };
    window.addEventListener('popstate', syncFromWindow);
    return () => window.removeEventListener('popstate', syncFromWindow);
  }, [hasBrowserWindow, initialSearch]);

  const params = React.useMemo(() => parseQualitySearch(searchState), [searchState]);

  const updateParams = React.useCallback(
    (patch: Partial<Record<keyof QualityUrlParams, string | null | undefined>>) => {
      const nextSearch = buildQualitySearch(searchRef.current, patch);
      searchRef.current = nextSearch;
      setSearchState(nextSearch);
      const basePath = currentPath && currentPath.trim().length > 0 ? currentPath : '/p/quality';
      navigate(`${basePath}${nextSearch}`);
    },
    [currentPath, navigate],
  );

  return {
    params,
    rawSearch: searchState,
    currentPath: currentPath && currentPath.trim().length > 0 ? currentPath : '/p/quality',
    updateParams,
  };
}

export function resolveHotspotFilter(
  rawFilter: string | null,
  isGitRepo: boolean,
): HotspotFilterKind {
  if (rawFilter && VALID_HOTSPOT_FILTERS.has(rawFilter as HotspotFilterKind)) {
    return rawFilter as HotspotFilterKind;
  }
  return isGitRepo ? 'all' : 'over-budget';
}

export function resolveStandardsFilter(rawFilter: string | null): StandardsFilterKind {
  if (rawFilter && VALID_STANDARDS_FILTERS.has(rawFilter as StandardsFilterKind)) {
    return rawFilter as StandardsFilterKind;
  }
  return 'all';
}

export function resolveAuditFilter(rawFilter: string | null): AuditScopeFilter {
  if (rawFilter && VALID_AUDIT_FILTERS.has(rawFilter as AuditScopeFilter)) {
    return rawFilter as AuditScopeFilter;
  }
  return 'active';
}

export function formatSignedDelta(
  delta: number | null | undefined,
  locale: SupportedStudioLocale,
): string | null {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) {
    return null;
  }
  if (delta === 0) {
    return '0';
  }
  const absFormatted = formatNumber(Math.abs(delta), undefined, locale);
  return delta > 0 ? `+${absFormatted}` : `−${absFormatted}`;
}

export function formatShortChartDate(
  timestamp: string,
  fallbackLabel: string,
  locale: SupportedStudioLocale,
): string {
  if (timestamp) {
    const parsed = new Date(timestamp);
    if (!Number.isNaN(parsed.getTime())) {
      try {
        return new Intl.DateTimeFormat(locale, {
          month: 'short',
          day: 'numeric',
        }).format(parsed);
      } catch {
        // Fall through to fallback label
      }
    }
  }
  return fallbackLabel;
}

export function formatShortChartTime(
  timestamp: string,
  locale: SupportedStudioLocale,
): string | null {
  if (!timestamp) {
    return null;
  }
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  try {
    return new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
    }).format(parsed);
  } catch {
    return null;
  }
}

export function splitFilePath(filePath: string): { basename: string; dir: string } {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx === -1) {
    return { basename: normalized, dir: '' };
  }
  return {
    basename: normalized.slice(idx + 1),
    dir: normalized.slice(0, idx),
  };
}

export function formatZoneAndDir(zoneLabel: string, dir: string): string {
  if (!dir || dir.trim().toLowerCase() === zoneLabel.trim().toLowerCase()) {
    return zoneLabel;
  }
  return `${zoneLabel} · ${dir}`;
}

export function getProviderLabel(provider: ProviderId, t: TranslateFn): string {
  switch (provider) {
    case 'builtin':
      return t('provider.builtin', undefined, 'Built-in engine');
    case 'devkit':
      return t('provider.devkit', undefined, 'kb-devkit');
    case 'knip':
      return t('provider.knip', undefined, 'Knip');
    case 'diff-guard':
      return t('provider.diffGuard', undefined, 'Diff guard');
    case 'external-ratchet':
      return t('provider.externalRatchet', undefined, 'External baseline');
    default:
      return provider;
  }
}
