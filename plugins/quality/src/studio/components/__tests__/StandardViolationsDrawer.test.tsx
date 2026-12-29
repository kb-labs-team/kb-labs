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
import { StandardViolationsDrawer } from '../StandardViolationsDrawer';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    UIDrawer: (props: { open?: boolean; title?: React.ReactNode; footer?: React.ReactNode; children?: React.ReactNode }) =>
      props.open
        ? React.createElement('aside', { role: 'dialog' }, React.createElement('header', null, props.title), props.children, props.footer)
        : null,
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

const SAMPLE_STANDARD: QualityStandardEntry = {
  id: 'knip:exports',
  domain: 'hygiene',
  title: 'Unused exported symbols',
  rationale: 'Dead exports obscure module contracts.',
  provider: 'knip',
  enforcement: 'ceiling',
  status: 'breached',
  currentCount: 2,
  ceilingCount: 1,
  initialCount: 3,
  newBreachCount: 1,
  canFreeze: true,
  canTighten: false,
  canLockStrict: false,
  violations: [
    {
      key: 'v-1',
      kind: 'export',
      path: 'plugins/quality/src/legacy.ts',
      line: 18,
      symbol: 'deprecatedFormatter',
      workspace: '@kb-labs/quality',
      underCeiling: true,
      message: 'Ratcheted unused export deprecatedFormatter',
      hint: 'Delete export once callers migrate.',
    },
    {
      key: 'v-2',
      kind: 'dependency',
      path: 'plugins/quality/package.json',
      dependency: 'unused-pkg',
      underCeiling: false,
      message: 'Unratcheted unused dependency unused-pkg',
    },
  ],
  agentBrief: 'Remove unused exports and dependencies.',
};

function renderViolationsDrawer(standard: QualityStandardEntry | null, locale: SupportedStudioLocale = 'en'): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?tab=standards']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider value={{ pluginId: '@kb-labs/quality', projectId: 'p-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/locales' } }}>
          <StandardViolationsDrawer standard={standard} canTighten onClose={() => {}} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

describe('StandardViolationsDrawer', () => {
  // case: S-475.5
  it('renders Under ceiling vs Active breach tags, symbol/dependency metadata, and zero CLI flags in EN', () => {
    expect(renderViolationsDrawer(null)).toBe('');

    const enHtml = renderViolationsDrawer(SAMPLE_STANDARD, 'en');
    expect(enHtml).toContain('role="dialog"');
    expect(enHtml).toContain('Offending items (2)');
    expect(enHtml).toContain('plugins/quality/src/legacy.ts:18');
    expect(enHtml).toContain('Under ceiling');
    expect(enHtml).toContain('Active breach');
    expect(enHtml).toContain('Symbol: deprecatedFormatter');
    expect(enHtml).toContain('Dependency: unused-pkg');
    expect(enHtml).toContain('@kb-labs/quality');
    expect(enHtml).not.toContain('--mode');
    expect(enHtml).not.toContain('--standard');
  });

  // case: S-475.5
  it('renders Russian standard title, metadata chips, and zero CLI flags in RU', () => {
    const ruHtml = renderViolationsDrawer(SAMPLE_STANDARD, 'ru');
    expect(ruHtml).toContain('Неиспользуемые экспортируемые символы');
    expect(ruHtml).toContain('Под потолком');
    expect(ruHtml).toContain('Новое нарушение');
    expect(ruHtml).toContain('Символ: deprecatedFormatter');
    expect(ruHtml).toContain('Зависимость: unused-pkg');
    expect(ruHtml).toContain('Скопировать бриф агенту');
    expect(ruHtml).not.toContain('--mode');
    expect(ruHtml).not.toContain('--standard');
  });
});
