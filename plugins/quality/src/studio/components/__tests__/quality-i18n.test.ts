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
  usePluginI18n,
  type PluginI18nDictionaryV1,
  type StudioLocaleContextValue,
  type SupportedStudioLocale,
} from '@kb-labs/sdk/studio';
import type { HotspotFileEntry } from '../../../contracts/index.js';
import {
  buildLocalizedFileSignals,
  getLocalizedProviderReason,
  getLocalizedStandardRationale,
  getLocalizedStandardTitle,
  type TranslateFn,
} from '../quality-i18n';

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

function capturePluginTranslator(locale: SupportedStudioLocale): TranslateFn {
  let captured: TranslateFn = (key, _params, fallback) => fallback ?? key;
  function Probe() {
    const { t } = usePluginI18n('@kb-labs/quality');
    captured = t;
    return null;
  }
  const scopedTree = React.createElement(PluginScopeProvider, {
    value: { pluginId: '@kb-labs/quality', projectId: 'p-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/locales' } },
    children: React.createElement(Probe),
  });
  const localizedTree = React.createElement(StudioLocaleProvider, {
    value: createLocaleContext(locale),
    children: scopedTree,
  });
  renderToStaticMarkup(React.createElement(MemoryRouter, { initialEntries: ['/p/quality'] }, localizedTree));
  return captured;
}

const SAMPLE_HOTSPOT: HotspotFileEntry = {
  path: 'plugins/quality/src/core/service.ts', role: 'prod', language: 'TypeScript', zoneId: 'plugins', zoneLabel: 'Plugins',
  codeLines: 940, commentLines: 15, blankLines: 25, budgetWarn: 600, budgetError: 900, budgetStatus: 'error',
  commits: 5, fixCommits: 2, linesAdded: 120, linesDeleted: 40, netDelta: 80, maxIndent: 7, p95Indent: 4, deepLinesCount: 11,
  pressureScore: 85, trend: 'rising', reasons: [], agentBrief: 'Split service.',
};

describe('quality-i18n', () => {
  // case: S-475.5
  it('localizes standard titles and rationales across builtin, devkit:*, knip:*, and custom rules in EN and RU', () => {
    const tEn = capturePluginTranslator('en');
    const tRu = capturePluginTranslator('ru');

    expect(getLocalizedStandardTitle({ id: 'budgets:prod-file-error', title: 'Under 850 lines' }, tEn)).toBe('Production files under 850 lines');
    expect(getLocalizedStandardTitle({ id: 'budgets:prod-file-error', title: 'Under 850 lines' }, tRu)).toBe('Файлы основного кода до 850 строк');
    expect(getLocalizedStandardTitle({ id: 'devkit:circular-deps', title: 'raw' }, tRu)).toBe('Отсутствие циклических зависимостей пакетов');
    expect(getLocalizedStandardTitle({ id: 'knip:unused-exports', title: 'raw' }, tRu)).toBe('Неиспользуемые экспортируемые символы');
    expect(getLocalizedStandardTitle({ id: 'custom:team-rule', title: 'Custom team rule' }, tRu)).toBe('Custom team rule');

    expect(getLocalizedStandardRationale({ id: 'budgets:test-file-error', rationale: 'raw' }, tEn)).toContain('monolithic fixture files');
    expect(getLocalizedStandardRationale({ id: 'devkit:deps', rationale: 'raw' }, tRu)).toContain('разрешённых архитектурных слоёв');
    expect(getLocalizedStandardRationale({ id: 'knip:files', rationale: 'raw' }, tRu)).toContain('осиротевшие модули');
    expect(getLocalizedStandardRationale({ id: 'custom:team-rule', rationale: 'Keep custom boundary.' }, tRu)).toBe('Keep custom boundary.');
  });

  // case: S-475.5
  it('localizes provider unavailability reasons and hotspot decomposition signals in EN and RU', () => {
    const tEn = capturePluginTranslator('en');
    const tRu = capturePluginTranslator('ru');

    expect(getLocalizedProviderReason({ id: 'devkit', reason: 'No devkit.yaml found' }, tRu)).toBe('В корне рабочей области не найден devkit.yaml.');
    expect(getLocalizedProviderReason({ id: 'knip', reason: 'Knip has not been scanned yet.' }, tRu)).toContain('Сканирование Knip ещё не запускалось');
    expect(getLocalizedProviderReason({ id: 'builtin', reason: undefined }, tEn)).toBeNull();

    const enSignals = buildLocalizedFileSignals(SAMPLE_HOTSPOT, true, 'en', tEn);
    expect(enSignals).toEqual([
      'Exceeds 900-line hard limit',
      '5 commits in window',
      '2 bug-fix commits',
      'Nesting depth 7 (11 deep lines)',
      'Fast growth (+80 lines)',
    ]);

    const ruSignals = buildLocalizedFileSignals(SAMPLE_HOTSPOT, true, 'ru', tRu);
    expect(ruSignals).toContain('Превышен лимит в 900 строк');
    expect(ruSignals).toContain('5 коммитов за период');
    expect(ruSignals).toContain('2 исправления');
    expect(ruSignals).toContain('Вложенность 7 (11 глубоких строк)');
  });
});
