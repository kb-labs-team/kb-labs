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
  type ArchitectureResponse,
} from '../../../contracts/index.js';
import { ArchitectureView } from '../ArchitectureView';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

const mockApiData = new Map<string, unknown>();
const mockApiErrors = new Map<string, Error>();

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useData: (endpoint: string) => {
      const err = mockApiErrors.get(endpoint) ?? null;
      if (err) {
        return { data: undefined, isLoading: false, isError: true, error: err, isFetching: false, refetch: async () => undefined };
      }
      return { data: mockApiData.get(endpoint), isLoading: !mockApiData.has(endpoint), isError: false, error: null, isFetching: false, refetch: async () => mockApiData.get(endpoint) };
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

function renderArchView(locale: SupportedStudioLocale = 'en', canManage = true): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?tab=architecture']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider value={{ pluginId: '@kb-labs/quality', projectId: 'proj-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/plugins/@kb-labs/quality/locales' } }}>
          <ArchitectureView focusedZoneId={null} canManage={canManage} onFocusZone={() => {}} onOpenSettings={() => {}} onNavigateTab={() => {}} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

const ARCH_URL = `${QUALITY_BASE_PATH}${QUALITY_ROUTES.ARCHITECTURE}`;
const BASE_META: ArchitectureResponse['meta'] = {
  scannedAt: '2026-12-29T15:30:00Z', isGitRepo: true, isShallowRepo: false, window: '30d',
  availableCommitsInWindow: 12, isPolicyDirty: false, isWorkspaceWritable: true, skippedProtectedFiles: 0,
};

describe('ArchitectureView', () => {
  beforeEach(() => {
    mockApiData.clear();
    mockApiErrors.clear();
  });

  // case: S-475.5
  it('renders loading skeleton and localized error state with Retry action', () => {
    expect(renderArchView('en')).not.toContain('Topological layer stack');

    mockApiErrors.set(ARCH_URL, new Error('Topology endpoint offline'));
    const errEn = renderArchView('en');
    expect(errEn).toContain('Could not load architectural topology');
    expect(errEn).toContain('Topology endpoint offline');
    expect(errEn).toContain('Retry');

    const errRu = renderArchView('ru');
    expect(errRu).toContain('Не удалось загрузить архитектуру');
    expect(errRu).toContain('Повторить');
  });

  // case: S-475.5
  it('renders clean state vs breaches table and circular package cycles in EN and RU', () => {
    mockApiData.set(ARCH_URL, { meta: BASE_META, source: 'inferred-dirs', configured: false, zones: [], breaches: [], cycles: [] } satisfies ArchitectureResponse);
    const cleanEn = renderArchView('en', true);
    expect(cleanEn).toContain('Zones inferred from top-level directories');
    expect(cleanEn).toContain('Configure zones');
    expect(cleanEn).toContain('All zone boundaries and dependency directions hold with zero circular dependencies.');

    mockApiData.set(ARCH_URL, {
      meta: BASE_META, source: 'devkit', configured: true, zones: [],
      cycles: [{ packages: ['@kb-labs/a', '@kb-labs/b'], status: 'breached' }],
      breaches: [{
        id: 'v-1', kind: 'zone-boundary', standardId: 'devkit:deps', fromZoneId: 'plugins', fromZoneLabel: 'Plugins',
        toZoneId: 'core', toZoneLabel: 'Core', file: 'plugins/x/src/index.ts', line: 9, specifier: '@kb-labs/core',
        status: 'breached', message: 'Forbidden direct import', hint: 'Use @kb-labs/sdk',
      }],
    } satisfies ArchitectureResponse);

    const breachEn = renderArchView('en');
    expect(breachEn).toContain('Circular package dependencies (1)');
    expect(breachEn).toContain('@kb-labs/a → @kb-labs/b → @kb-labs/a');
    expect(breachEn).toContain('Boundary breaches &amp; ratcheted imports (1)');
    expect(breachEn).toContain('plugins/x/src/index.ts:9');

    const breachRu = renderArchView('ru');
    expect(breachRu).toContain('Циклические зависимости пакетов (1)');
    expect(breachRu).toContain('Нарушения границ и импорты под потолком (1)');
    expect(breachRu).toContain('Новое нарушение');
  });
});
