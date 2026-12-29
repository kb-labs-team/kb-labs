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
  type StandardsResponse,
} from '../../../contracts/index.js';
import { StandardsView } from '../StandardsView';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

const mockApiData = new Map<string, unknown>();

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    UIDrawer: (props: { open?: boolean; title?: React.ReactNode; children?: React.ReactNode }) =>
      props.open
        ? React.createElement('aside', { role: 'dialog', 'data-drawer-open': 'true' }, React.createElement('header', null, props.title), props.children)
        : null,
    useData: (endpoint: string) => ({
      data: mockApiData.get(endpoint), isLoading: !mockApiData.has(endpoint), isError: false, error: null, isFetching: false, refetch: async () => undefined,
    }),
    useMutateData: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(async () => ({ ok: true, approvedCount: 0 })), isLoading: false, isError: false, error: null, data: undefined }),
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

function extractRoleButtonDivBodies(html: string): string[] {
  const bodies: string[] = [];
  const startRegex = /<div\b[^>]*\brole="button"[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = startRegex.exec(html)) !== null) {
    let depth = 1;
    const tagScan = /<\/?div\b[^>]*>/g;
    tagScan.lastIndex = match.index + match[0].length;
    let tok: RegExpExecArray | null;
    while ((tok = tagScan.exec(html)) !== null && depth > 0) {
      depth += tok[0].startsWith('</') ? -1 : 1;
      if (depth === 0) {
        bodies.push(html.slice(match.index + match[0].length, tok.index));
      }
    }
  }
  return bodies;
}

const STANDARDS_URL = `${QUALITY_BASE_PATH}${QUALITY_ROUTES.STANDARDS}`;
const SAMPLE_DATA: StandardsResponse = {
  meta: { scannedAt: '2026-12-29T15:00:00Z', isGitRepo: true, isShallowRepo: false, window: '30d', availableCommitsInWindow: 8, isPolicyDirty: false, isWorkspaceWritable: true, skippedProtectedFiles: 0 },
  providers: [{ id: 'builtin', displayName: 'Built-in', available: true, status: 'ready', activeCheckCount: 2 }],
  standards: [{
    id: 'budgets:prod-file-error', domain: 'modularity', title: 'Production files under 900 lines', rationale: 'Keep files modular.',
    provider: 'builtin', enforcement: 'strict', status: 'breached', currentCount: 4, ceilingCount: null, initialCount: null,
    newBreachCount: 4, canFreeze: true, canTighten: false, canLockStrict: false,
    violations: [{ key: 'f-1', kind: 'file', path: 'plugins/p/src/big.ts', underCeiling: false, message: '980 lines' }],
    agentBrief: 'Decompose big.ts below 900 lines.',
  }],
};

function renderStandards(opts: { canManage: boolean; canTighten: boolean; urlStandard?: string | null; locale?: SupportedStudioLocale }): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?tab=standards']}>
      <StudioLocaleProvider value={createLocaleContext(opts.locale ?? 'en')}>
        <PluginScopeProvider value={{ pluginId: '@kb-labs/quality', projectId: 'p-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/locales' } }}>
          <StandardsView urlFilter={null} urlStandard={opts.urlStandard ?? null} canManage={opts.canManage} canTighten={opts.canTighten} onUpdateParams={() => {}} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

describe('StandardsView', () => {
  beforeEach(() => {
    mockApiData.clear();
    mockApiData.set(STANDARDS_URL, SAMPLE_DATA);
  });

  // case: S-475.6
  it('renders Set ceiling (N) for admins, Request ceiling (N) for developers in EN & RU, and zero nested role="button" wrappers', () => {
    const adminHtml = renderStandards({ canManage: true, canTighten: true, locale: 'en' });
    expect(adminHtml).toContain('Set ceiling (4)');
    expect(adminHtml).not.toContain('Request ceiling (4)');

    const devEnHtml = renderStandards({ canManage: false, canTighten: true, locale: 'en' });
    expect(devEnHtml).toContain('Request ceiling (4)');
    expect(devEnHtml).not.toContain('Set ceiling (4)');

    const devRuHtml = renderStandards({ canManage: false, canTighten: true, locale: 'ru' });
    expect(devRuHtml).toContain('Запросить потолок (4)');

    const roleButtonBodies = extractRoleButtonDivBodies(adminHtml);
    expect(roleButtonBodies.length).toBeGreaterThan(0);
    for (const inner of roleButtonBodies) {
      expect(inner).not.toContain('<button');
      expect(inner).not.toContain('role="button"');
    }
  });

  // case: S-475.7
  it('opens StandardViolationsDrawer when deep-linked with Activity reference slug urlStandard="budgets--prod-file-error"', () => {
    const slugHtml = renderStandards({ canManage: false, canTighten: true, urlStandard: 'budgets--prod-file-error', locale: 'en' });
    expect(slugHtml).toContain('data-drawer-open="true"');
    expect(slugHtml).toContain('plugins/p/src/big.ts');
    expect(slugHtml).toContain('Decompose big.ts below 900 lines.');
  });
});
