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
import type { DiffGuardRule, ProviderHealthSummary } from '../../../contracts/index.js';
import { SettingsProvidersAndGuardsSection } from '../SettingsProvidersAndGuardsSection';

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

const SAMPLE_PROVIDERS: ProviderHealthSummary[] = [
  { id: 'devkit', displayName: 'kb-devkit', available: true, status: 'ready', activeCheckCount: 9 },
  {
    id: 'knip',
    displayName: 'Knip',
    available: false,
    status: 'unavailable',
    reason: 'No knip configuration found in workspace.',
    activeCheckCount: 0,
  },
];

const SAMPLE_GUARDS: DiffGuardRule[] = [
  {
    id: 'no-debugger',
    title: 'No debugger statements',
    glob: '**/*.{ts,tsx}',
    pattern: '\\bdebugger\\b',
    isRegex: true,
    hint: 'Remove debugger before committing.',
    enabled: true,
  },
  {
    id: 'no-todo-fixme',
    title: 'No untracked FIXME comments',
    glob: 'src/**/*.ts',
    pattern: 'FIXME:',
    hint: 'Link an issue.',
    enabled: false,
  },
];

function renderProvidersAndGuards(guards: DiffGuardRule[], locale: SupportedStudioLocale = 'en'): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?view=settings']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider value={{ pluginId: '@kb-labs/quality', projectId: 'p-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/locales' } }}>
          <SettingsProvidersAndGuardsSection
            providers={SAMPLE_PROVIDERS}
            diffGuards={guards}
            onChangeDiffGuards={() => {}}
          />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

describe('SettingsProvidersAndGuardsSection', () => {
  // case: S-475.5
  it('renders Ready vs Provider unavailable with localized reasons and diff guards with Regex badge', () => {
    const enHtml = renderProvidersAndGuards(SAMPLE_GUARDS, 'en');
    expect(enHtml).toContain('Ready');
    expect(enHtml).toContain('9 active checks');
    expect(enHtml).toContain('Provider unavailable');
    expect(enHtml).toContain('No knip configuration found in workspace.');
    expect(enHtml).toContain('No debugger statements');
    expect(enHtml).toContain('Regex');
    expect(enHtml).toContain('**/*.{ts,tsx} · \\bdebugger\\b');

    const ruHtml = renderProvidersAndGuards(SAMPLE_GUARDS, 'ru');
    expect(ruHtml).toContain('Активен');
    expect(ruHtml).toContain('Провайдер недоступен');
    expect(ruHtml).toContain('В рабочей области не найдена конфигурация Knip.');
    expect(ruHtml).not.toContain('No knip configuration found in workspace.');
  });

  // case: S-475.5
  it('renders localized empty diff guards state when no guards are configured', () => {
    expect(renderProvidersAndGuards([], 'en')).toContain('No new-code diff guards configured.');
    expect(renderProvidersAndGuards([], 'ru')).toContain('Правила защиты нового кода не заданы.');
  });
});
