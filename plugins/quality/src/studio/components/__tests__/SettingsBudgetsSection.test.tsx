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
import {
  DEFAULT_QUALITY_POLICY,
  type ModularityBudgets,
  type SettingsPreviewResponse,
} from '../../../contracts/index.js';
import {
  SettingsBudgetsSection,
  type CeilingTransitionChoice,
} from '../SettingsBudgetsSection';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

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

function renderBudgets(opts: {
  budgets?: ModularityBudgets;
  prodOrderInvalid?: boolean;
  testOrderInvalid?: boolean;
  preview?: SettingsPreviewResponse | null;
  applyTransition?: CeilingTransitionChoice;
  locale?: SupportedStudioLocale;
} = {}): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?view=settings']}>
      <StudioLocaleProvider value={createLocaleContext(opts.locale ?? 'en')}>
        <PluginScopeProvider value={{ pluginId: '@kb-labs/quality', projectId: 'p-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/locales' } }}>
          <SettingsBudgetsSection
            budgets={opts.budgets ?? DEFAULT_QUALITY_POLICY.budgets}
            prodOrderInvalid={opts.prodOrderInvalid ?? false}
            testOrderInvalid={opts.testOrderInvalid ?? false}
            preview={opts.preview ?? null}
            applyTransition={opts.applyTransition ?? 'none'}
            onChangeBudgets={() => {}}
            onChangeTransition={() => {}}
          />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

const BASE_PREVIEW: Omit<SettingsPreviewResponse, 'transition'> = {
  totalProdFiles: 100,
  totalTestFiles: 50,
  prodWarnCount: 4,
  prodErrorCount: 3,
  testWarnCount: 1,
  testErrorCount: 0,
  currentProdErrorCount: 3,
  existingProdCeiling: 8,
};

describe('SettingsBudgetsSection', () => {
  // case: S-475.5
  it('renders prod/test threshold inputs, active preset aria-pressed="true", and order validation errors', () => {
    const html = renderBudgets();
    expect(html).toContain('id="quality-prod-warn"');
    expect(html).toContain('id="quality-prod-error"');
    expect(html).toContain('id="quality-test-warn"');
    expect(html).toContain('id="quality-test-error"');
    expect(html).toContain('id="quality-max-nesting"');
    expect(html).toMatch(/aria-pressed="true"[^>]*>[\s\S]*?600 \/ 900/);
    expect(html).toMatch(/aria-pressed="true"[^>]*>[\s\S]*?900 \/ 1400/);
    expect(html).toMatch(/aria-pressed="false"[^>]*>[\s\S]*?400 \/ 600/);

    const invalidEn = renderBudgets({
      budgets: { ...DEFAULT_QUALITY_POLICY.budgets, prodFileLines: { warn: 950, error: 900 } },
      prodOrderInvalid: true,
    });
    expect(invalidEn).toContain('Warning threshold must be lower than the hard limit.');

    const invalidRu = renderBudgets({ prodOrderInvalid: true, locale: 'ru' });
    expect(invalidRu).toContain('Порог предупреждения должен быть меньше жёсткого лимита.');
  });

  // case: S-475.5
  it('renders offer-freeze, offer-tighten, and offer-lock-strict preview transition checkboxes', () => {
    const freezeHtml = renderBudgets({
      preview: { ...BASE_PREVIEW, transition: { kind: 'offer-freeze', recommendedCeiling: 3, deltaFiles: 3 } },
      applyTransition: 'freeze',
    });
    expect(freezeHtml).toContain('Freeze 3 existing oversized files under a shrink-only debt ceiling so CI stays green');

    const tightenHtml = renderBudgets({
      preview: { ...BASE_PREVIEW, transition: { kind: 'offer-tighten', recommendedCeiling: 3, deltaFiles: -5 } },
      applyTransition: 'tighten',
    });
    expect(tightenHtml).toContain('Tighten existing debt ceiling downward (8 → 3) so raising the limit does not open free debt slots');

    const strictHtml = renderBudgets({
      preview: { ...BASE_PREVIEW, prodErrorCount: 0, transition: { kind: 'offer-lock-strict', recommendedCeiling: 0, deltaFiles: -8 } },
      applyTransition: 'lock-strict',
    });
    expect(strictHtml).toContain('Zero files exceed this limit — remove the legacy debt ceiling and lock strict (0)');
  });
});
