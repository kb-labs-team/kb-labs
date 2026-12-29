import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import {
  PluginScopeProvider,
  StudioLocaleProvider,
  formatIcuMessage,
  type PluginI18nDictionaryV1,
  type StudioLocaleContextValue,
  type SupportedStudioLocale,
} from '@kb-labs/sdk/studio';
import type { AgentGuardrailsPolicy } from '../../../contracts/index.js';
import { SettingsGuardrailsSection } from '../SettingsGuardrailsSection';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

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

function renderGuardrails(policy: AgentGuardrailsPolicy, locale: SupportedStudioLocale = 'en'): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?view=settings']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider
          value={{
            pluginId: '@kb-labs/quality',
            projectId: 'proj-1',
            i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/plugins/@kb-labs/quality/locales' },
          }}
        >
          <SettingsGuardrailsSection agentGuardrails={policy} onChangeGuardrails={() => {}} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

const ENABLED_POLICY: AgentGuardrailsPolicy = {
  blockOversizedGrowth: true,
  maxOversizedGrowthLines: 25,
  enforceDiffGuards: true,
  enforceRatchets: true,
};

describe('SettingsGuardrailsSection', () => {
  // case: S-475.5
  it('renders 3 guardrail switches and conditional emergency growth tolerance input in EN', () => {
    const enHtml = renderGuardrails(ENABLED_POLICY, 'en');
    expect(enHtml).toContain('Agent guardrails');
    expect(enHtml).toContain('Block net growth on files already over the hard line limit');
    expect(enHtml).toContain('Allowed emergency growth tolerance (lines)');
    expect(enHtml).toContain('id="quality-max-growth-lines"');
    expect(enHtml).toContain('value="25"');
    expect(enHtml).toContain('Enforce new-code diff guards in quality diff');
    expect(enHtml).toContain('Enforce scoped debt ceilings on changed files');
    expect((enHtml.match(/role="switch"/g) ?? []).length).toBe(3);

    const disabledGrowthHtml = renderGuardrails({ ...ENABLED_POLICY, blockOversizedGrowth: false }, 'en');
    expect(disabledGrowthHtml).not.toContain('id="quality-max-growth-lines"');
  });

  // case: S-475.5
  it('renders all 3 guardrail switches and growth tolerance field localized in Russian', () => {
    const ruHtml = renderGuardrails(ENABLED_POLICY, 'ru');
    expect(ruHtml).toContain('Ограничения для AI-агентов');
    expect(ruHtml).toContain('Блокировать рост файлов, уже превысивших жёсткий лимит строк');
    expect(ruHtml).toContain('Допустимый аварийный прирост (строк)');
    expect(ruHtml).toContain('Проверять защиту нового кода в quality diff');
    expect(ruHtml).toContain('Проверять адресные потолки техдолга в изменённых файлах');
  });
});
