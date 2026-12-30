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
  DEFAULT_QUALITY_POLICY,
  DEFAULT_QUALITY_RUNTIME_SETTINGS,
  QUALITY_BASE_PATH,
  QUALITY_CONFIG_SECTION,
  QUALITY_ROUTES,
  type SettingsResponse,
} from '../../../contracts/index.js';
import { SettingsView } from '../SettingsView';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

const mockApiData = new Map<string, unknown>();
const mockApiErrors = new Map<string, Error>();
const requestedEndpoints: string[] = [];

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    UIDrawer: (props: { open?: boolean; children?: React.ReactNode }) =>
      props.open ? React.createElement('aside', { role: 'dialog' }, props.children) : null,
    useData: (endpoint: string, options?: { enabled?: boolean }) => {
      if (options?.enabled === false) {
        return { data: undefined, isLoading: false, isError: false, error: null, isFetching: false, refetch: async () => undefined };
      }
      requestedEndpoints.push(endpoint);
      const err = mockApiErrors.get(endpoint) ?? null;
      if (err) { return { data: undefined, isLoading: false, isError: true, error: err, isFetching: false, refetch: async () => undefined }; }
      return { data: mockApiData.get(endpoint), isLoading: !mockApiData.has(endpoint), isError: false, error: null, isFetching: false, refetch: async () => undefined };
    },
    useMutateData: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(async () => ({ ok: true })), isLoading: false, isError: false, error: null, data: undefined }),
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

function renderSettings(canManage: boolean, locale: SupportedStudioLocale = 'en'): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?view=settings']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider value={{ pluginId: '@kb-labs/quality', projectId: 'p-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/locales' } }}>
          <SettingsView canManage={canManage} onViewStandards={() => {}} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

const SETTINGS_URL = `${QUALITY_BASE_PATH}${QUALITY_ROUTES.SETTINGS}`;

function makeSettingsResponse(overrides?: Partial<Pick<SettingsResponse, 'hasCustomConfig'>>): SettingsResponse {
  return {
    meta: {
      scannedAt: '2026-12-29T15:00:00Z',
      isGitRepo: true,
      isShallowRepo: false,
      window: '30d',
      availableCommitsInWindow: 10,
      skippedProtectedFiles: 0,
    },
    policy: DEFAULT_QUALITY_POLICY,
    runtimeSettings: DEFAULT_QUALITY_RUNTIME_SETTINGS,
    providers: [],
    hasCustomConfig: overrides?.hasCustomConfig ?? true,
    configSection: QUALITY_CONFIG_SECTION,
  };
}

describe('SettingsView', () => {
  beforeEach(() => {
    mockApiData.clear();
    mockApiErrors.clear();
    requestedEndpoints.length = 0;
  });

  // case: S-475.5
  it('gates non-admin viewers without fetching /settings and renders loading and error states', () => {
    const nonAdminHtml = renderSettings(false, 'en');
    expect(nonAdminHtml).toContain('Quality policies are managed by project admins');
    expect(nonAdminHtml).toContain('View active standards');
    expect(requestedEndpoints).not.toContain(SETTINGS_URL);

    const loadingHtml = renderSettings(true, 'en');
    expect(loadingHtml).toContain('Quality settings');
    expect(loadingHtml).not.toContain('Modularity budgets');

    mockApiErrors.set(SETTINGS_URL, new Error('Settings store unreachable'));
    const errHtml = renderSettings(true, 'en');
    expect(errHtml).toContain('Could not load quality settings');
    expect(errHtml).toContain('Settings store unreachable');
    expect(errHtml).toContain('Retry');
  });

  // case: S-475.5
  it('renders kb.config.jsonc (plugins.quality) provenance, segmented section filter, and zero .kb/quality.json references in EN & RU', () => {
    mockApiData.set(SETTINGS_URL, makeSettingsResponse({ hasCustomConfig: false }));
    const defaultsEnHtml = renderSettings(true, 'en');
    expect(defaultsEnHtml).toContain('Plugin configuration (kb.config.jsonc → plugins.quality)');
    expect(defaultsEnHtml).toContain('Defaults');
    expect(defaultsEnHtml).toContain('All sections');
    expect(defaultsEnHtml).toContain('Budgets &amp; agents');
    expect(defaultsEnHtml).not.toContain('.kb/quality.json');
    expect(defaultsEnHtml).not.toContain('Unsaved changes');

    mockApiData.set(SETTINGS_URL, makeSettingsResponse({ hasCustomConfig: true }));
    const customRuHtml = renderSettings(true, 'ru');
    expect(customRuHtml).toContain('Настройки плагина (kb.config.jsonc → plugins.quality)');
    expect(customRuHtml).toContain('Все разделы');
    expect(customRuHtml).toContain('Бюджеты и агенты');
    expect(customRuHtml).not.toContain('По умолчанию');
    expect(customRuHtml).not.toContain('.kb/quality.json');
  });
});
