import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import {
  PluginScopeProvider,
  StudioLocaleProvider,
  formatIcuMessage,
  type PluginI18nDictionaryV1,
  type StudioLocaleContextValue,
  type SupportedStudioLocale,
} from '@kb-labs/sdk/studio';
import type { QualityStandardEntry } from '../../../contracts/index.js';
import { RequestCeilingDrawer } from '../RequestCeilingDrawer';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    UIDrawer: (props: { open?: boolean; title?: React.ReactNode; footer?: React.ReactNode; children?: React.ReactNode }) =>
      props.open
        ? React.createElement(
            'aside',
            { role: 'dialog', 'data-drawer-open': 'true' },
            React.createElement('header', null, props.title),
            React.createElement('div', null, props.children),
            props.footer ? React.createElement('footer', null, props.footer) : null,
          )
        : null,
    useMutateData: () => ({
      mutate: vi.fn(),
      mutateAsync: vi.fn(async () => ({ ok: true })),
      isLoading: false,
      isError: false,
      error: null,
      data: undefined,
    }),
  };
});

function createLocaleContext(locale: SupportedStudioLocale): StudioLocaleContextValue {
  return {
    preference: locale,
    locale,
    dir: 'ltr',
    supportedLocales: ['en', 'ru'],
    setLocale: () => {},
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

function renderRequestDrawer(standard: QualityStandardEntry | null, locale: SupportedStudioLocale = 'en'): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?tab=standards']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider
          value={{
            pluginId: '@kb-labs/quality',
            projectId: 'proj-1',
            i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/plugins/@kb-labs/quality/locales' },
          }}
        >
          <RequestCeilingDrawer standard={standard} onClose={() => {}} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

const SAMPLE_STANDARD: QualityStandardEntry = {
  id: 'budgets:prod-file-error',
  domain: 'modularity',
  title: 'Production files under 900 lines',
  rationale: 'Keep production modules focused.',
  provider: 'builtin',
  enforcement: 'strict',
  status: 'breached',
  currentCount: 4,
  ceilingCount: null,
  initialCount: null,
  newBreachCount: 4,
  canFreeze: true,
  canTighten: false,
  canLockStrict: false,
  violations: [],
  agentBrief: 'Split oversized files.',
};

describe('RequestCeilingDrawer', () => {
  // case: S-475.6
  it('renders closed when standard is null and opens in EN with disabled Send to Activity inbox when reason < 3 chars', () => {
    expect(renderRequestDrawer(null, 'en')).toBe('');

    const enHtml = renderRequestDrawer(SAMPLE_STANDARD, 'en');
    expect(enHtml).toContain('role="dialog"');
    expect(enHtml).toContain('Request debt-ceiling approval');
    expect(enHtml).toContain('Production files under 900 lines');
    expect(enHtml).toContain('Engineering justification');
    expect(enHtml).toContain('Send to Activity inbox');
    expect(enHtml).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Send to Activity inbox/);
  });

  // case: S-475.6
  it('renders localized Russian standard title and disabled submit button without English leaks', () => {
    const ruHtml = renderRequestDrawer(SAMPLE_STANDARD, 'ru');
    expect(ruHtml).toContain('role="dialog"');
    expect(ruHtml).toContain('Запросить утверждение потолка техдолга');
    expect(ruHtml).toContain('Файлы основного кода до 900 строк');
    expect(ruHtml).toContain('Отправить во входящие Activity');
    expect(ruHtml).not.toContain('Production files under 900 lines');
    expect(ruHtml).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Отправить во входящие Activity/);
  });
});
