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
import type { CodebaseClassification, ZonePolicyRule } from '../../../contracts/index.js';
import { SettingsClassificationSection } from '../SettingsClassificationSection';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    UIDrawer: (props: { open?: boolean; children?: React.ReactNode }) =>
      props.open ? React.createElement('aside', { role: 'dialog' }, props.children) : null,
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

const SAMPLE_CLASSIFICATION: CodebaseClassification = {
  testGlobs: ['**/*.spec.ts', 'e2e/**'],
  ignoreGlobs: ['dist/**', '**/*.gen.ts'],
};

const SAMPLE_ZONES: ZonePolicyRule[] = [
  {
    id: 'core',
    label: 'Core',
    layer: 0,
    globs: ['core/**'],
    isolateSiblings: true,
    forbidNodeBuiltins: true,
  },
];

function renderClassification(zones: ZonePolicyRule[], locale: SupportedStudioLocale = 'en'): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?view=settings']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider value={{ pluginId: '@kb-labs/quality', projectId: 'p-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/locales' } }}>
          <SettingsClassificationSection
            classification={SAMPLE_CLASSIFICATION}
            zones={zones}
            onChangeClassification={() => {}}
            onChangeZones={() => {}}
          />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

describe('SettingsClassificationSection', () => {
  // case: S-475.5
  it('renders testGlobs, ignoreGlobs, and fallback zone Layer / Isolated siblings / No Node built-ins tags in EN and RU', () => {
    const enHtml = renderClassification(SAMPLE_ZONES, 'en');
    expect(enHtml).toContain('**/*.spec.ts');
    expect(enHtml).toContain('e2e/**');
    expect(enHtml).toContain('dist/**');
    expect(enHtml).toContain('**/*.gen.ts');
    expect(enHtml).toContain('Core (core)');
    expect(enHtml).toContain('Layer 0');
    expect(enHtml).toContain('Isolated siblings');
    expect(enHtml).toContain('No Node built-ins');
    expect(enHtml).toContain('core/**');

    const ruHtml = renderClassification(SAMPLE_ZONES, 'ru');
    expect(ruHtml).toContain('Слой 0');
    expect(ruHtml).toContain('Без связей внутри');
    expect(ruHtml).toContain('Без Node API');
  });

  // case: S-475.5
  it('renders empty fallback zones notice when no zones are configured', () => {
    const emptyEn = renderClassification([], 'en');
    expect(emptyEn).toContain('No fallback zones configured in .kb/quality.json.');

    const emptyRu = renderClassification([], 'ru');
    expect(emptyRu).toContain('В .kb/quality.json пока не задано резервных зон.');
  });
});
