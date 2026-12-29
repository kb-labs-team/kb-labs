import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PluginScopeProvider,
  StudioLocaleProvider,
  formatIcuMessage,
  type PluginI18nDictionaryV1,
  type StudioLocaleContextValue,
  type SupportedStudioLocale,
} from '@kb-labs/sdk/studio';
import {
  QUALITY_BASE_PATH,
  QUALITY_ROUTES,
  type HotspotFileEntry,
  type HotspotsResponse,
} from '../../../contracts/index.js';
import { HotspotsView } from '../HotspotsView';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

const mockApiData = new Map<string, unknown>();
const mockApiErrors = new Map<string, Error>();

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    UIDrawer: (props: { open?: boolean; children?: React.ReactNode }) => (props.open ? React.createElement('aside', { role: 'dialog' }, props.children) : null),
    useData: (endpoint: string) => {
      const err = mockApiErrors.get(endpoint) ?? null;
      if (err) { return { data: undefined, isLoading: false, isError: true, error: err, isFetching: false, refetch: async () => undefined }; }
      return { data: mockApiData.get(endpoint), isLoading: !mockApiData.has(endpoint), isError: false, error: null, isFetching: false, refetch: async () => undefined };
    },
  };
});

function createLocaleContext(locale: SupportedStudioLocale): StudioLocaleContextValue {
  return {
    preference: locale, locale, dir: 'ltr', supportedLocales: ['en', 'ru'], setLocale: () => {},
    t: (key, params, fallback) => {
      const tpl = fallback ?? key;
      if (!params) { return tpl; }
      const res = formatIcuMessage(tpl, params, locale);
      return res.ok ? res.text : tpl;
    },
    getCachedPluginDictionary: (_s, target) => (target === 'ru' ? RU_DICT : EN_DICT),
    loadPluginDictionary: async (_s, target) => (target === 'ru' ? RU_DICT : EN_DICT),
  };
}

function makeItem(overrides: Partial<HotspotFileEntry>): HotspotFileEntry {
  return {
    path: 'core/runtime/src/engine.ts', role: 'prod', language: 'TypeScript', zoneId: 'core', zoneLabel: 'Core',
    packageName: '@kb-labs/core', codeLines: 930, commentLines: 20, blankLines: 30, budgetWarn: 600, budgetError: 900,
    budgetStatus: 'error', commits: 8, fixCommits: 1, linesAdded: 120, linesDeleted: 40, netDelta: 80, maxIndent: 6,
    p95Indent: 3, deepLinesCount: 5, pressureScore: 80, trend: 'rising', reasons: [], agentBrief: 'Split engine.',
    ...overrides,
  };
}

function renderHotspots(opts: { filter?: string | null; zone?: string | null; q?: string | null; locale?: SupportedStudioLocale } = {}): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?tab=hotspots']}>
      <StudioLocaleProvider value={createLocaleContext(opts.locale ?? 'en')}>
        <PluginScopeProvider value={{ pluginId: '@kb-labs/quality', projectId: 'p-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/locales' } }}>
          <HotspotsView window="30d" urlFilter={opts.filter ?? null} urlZone={opts.zone ?? null} urlFile={null} urlQuery={opts.q ?? null} onUpdateParams={() => {}} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

const HOTSPOTS_URL = `${QUALITY_BASE_PATH}${QUALITY_ROUTES.HOTSPOTS}`;

describe('HotspotsView', () => {
  beforeEach(() => {
    mockApiData.clear();
    mockApiErrors.clear();
  });

  // case: S-475.5
  it('renders loading skeleton and error panel with Retry', () => {
    expect(renderHotspots()).not.toContain('Filter by file path');

    mockApiErrors.set(HOTSPOTS_URL, new Error('Hotspots query failed'));
    const errHtml = renderHotspots();
    expect(errHtml).toContain('Could not load file hotspots');
    expect(errHtml).toContain('Hotspots query failed');
    expect(errHtml).toContain('Retry');
  });

  // case: S-475.5
  it('filters by segment, zone selector, and path search query while rendering Steady vs Churn rising tags', () => {
    mockApiData.set(HOTSPOTS_URL, {
      meta: { scannedAt: '2026-12-29T15:00:00Z', isGitRepo: true, isShallowRepo: false, window: '30d', availableCommitsInWindow: 15, isPolicyDirty: false, isWorkspaceWritable: true, skippedProtectedFiles: 0 },
      zones: [{ id: 'core', label: 'Core' }, { id: 'plugins', label: 'Plugins' }],
      items: [
        makeItem({ path: 'core/runtime/src/engine.ts', zoneId: 'core', zoneLabel: 'Core', trend: 'rising', budgetStatus: 'error' }),
        makeItem({ path: 'plugins/qa/src/helper.ts', zoneId: 'plugins', zoneLabel: 'Plugins', trend: 'steady', budgetStatus: 'within', codeLines: 220 }),
      ],
      totalCount: 2,
    } satisfies HotspotsResponse);

    const allHtml = renderHotspots();
    expect(allHtml).toContain('Overheating');
    expect(allHtml).toContain('Fastest growing');
    expect(allHtml).toContain('Churn rising ↑');
    expect(allHtml).toContain('Steady');

    const filteredHtml = renderHotspots({ filter: 'over-budget', zone: 'core', q: 'engine' });
    expect(filteredHtml).toContain('engine.ts');
    expect(filteredHtml).not.toContain('helper.ts');
  });

  // case: S-475.5
  it('renders non-Git snapshot-only activity column in EN and RU', () => {
    mockApiData.set(HOTSPOTS_URL, {
      meta: { scannedAt: '2026-12-29T15:00:00Z', isGitRepo: false, isShallowRepo: false, window: '30d', availableCommitsInWindow: 0, isPolicyDirty: false, isWorkspaceWritable: true, skippedProtectedFiles: 0 },
      zones: [{ id: 'core', label: 'Core' }],
      items: [makeItem({ trend: 'steady' })],
      totalCount: 1,
    } satisfies HotspotsResponse);

    const enHtml = renderHotspots({ locale: 'en' });
    expect(enHtml).toContain('Non-Git snapshot — sorted by line and nesting budgets');
    expect(enHtml).toContain('Snapshot only');

    const ruHtml = renderHotspots({ locale: 'ru' });
    expect(ruHtml).toContain('Только снимок');
    expect(ruHtml).toContain('Стабильно');
  });
});
