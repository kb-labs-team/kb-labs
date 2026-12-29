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
import type { OverviewResponse } from '../../../contracts/index.js';
import { OverviewPreviewPanels } from '../OverviewPreviewPanels';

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

function makeOverviewData(overrides?: Partial<OverviewResponse>): OverviewResponse {
  return {
    meta: { scannedAt: '2026-12-29T15:00:00Z', isGitRepo: true, isShallowRepo: false, window: '30d', availableCommitsInWindow: 20, isPolicyDirty: false, isWorkspaceWritable: true, skippedProtectedFiles: 0 },
    providers: [],
    verdict: { tone: 'warning', activeStandardsTotal: 8, standardsMet: 8, standardsBreached: 0, standardsUnderCeiling: 6, unavailableProviders: 0 },
    metrics: {
      prodLines: 20000, prodLinesDelta: 100, testLines: 12000, testLinesDelta: 80, docsLines: 500, configLines: 300,
      totalFiles: 120, prodFiles: 70, testFiles: 40, testToProdRatio: 0.6, testToProdRatioDelta: 0, filesOverBudget: 6,
      filesOverBudgetWarn: 4, filesOverBudgetError: 2, filesOverBudgetDelta: 0, debtRemaining: 12, debtInitialTotal: 20,
      debtBurnedPercent: 40, activeCeilingsCount: 8,
    },
    trends: [],
    anatomyByZone: [],
    anatomyByLanguage: [],
    topHotspots: Array.from({ length: 6 }, (_, i) => ({
      path: `plugins/p/src/file-${i + 1}.ts`, role: 'prod' as const, language: 'TypeScript', zoneId: 'plugins', zoneLabel: 'Plugins',
      codeLines: 950 - i * 20, commentLines: 10, blankLines: 15, budgetWarn: 600, budgetError: 900, budgetStatus: 'error' as const,
      commits: 9, fixCommits: 1, linesAdded: 80, linesDeleted: 20, netDelta: 60, maxIndent: 6, p95Indent: 3, deepLinesCount: 4,
      pressureScore: 75, trend: 'rising' as const, reasons: [], agentBrief: 'Split module.',
    })),
    allHotspotsWithinBudget: false,
    totalAttentionHotspots: 9,
    topCeilings: Array.from({ length: 6 }, (_, i) => ({
      standardId: i === 0 ? 'budgets:prod-file-error' : `devkit:rule-${i}`,
      title: `Rule ${i}`, domain: 'modularity' as const, provider: 'builtin' as const,
      currentCount: 3, ceilingCount: 8, initialCount: 10, status: 'burning-down' as const,
    })),
    ...overrides,
  };
}

function renderPanels(data: OverviewResponse, locale: SupportedStudioLocale = 'en'): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider value={{ pluginId: '@kb-labs/quality', projectId: 'p-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/locales' } }}>
          <OverviewPreviewPanels data={data} onNavigateTab={() => {}} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

describe('OverviewPreviewPanels', () => {
  // case: S-475.5
  it('renders attention hotspots, debt ceilings burn-down meters, 5-row cap, and Showing X of Y footers', () => {
    const html = renderPanels(makeOverviewData(), 'en');
    expect(html).toContain('Hotspots needing attention');
    expect(html).toContain('Active debt ceilings');
    expect(html).toContain('file-1.ts');
    expect(html).toContain('file-5.ts');
    expect(html).not.toContain('file-6.ts');
    expect(html).toContain('Showing 5 of 9');
    expect(html).toContain('Showing 5 of 8');
    expect(html).toContain('3 of 8 under ceiling');
  });

  // case: S-475.5
  it('renders clean hotspots and strict Enforced constitution box in EN and RU', () => {
    const cleanData = makeOverviewData({
      allHotspotsWithinBudget: true,
      totalAttentionHotspots: 0,
      topHotspots: makeOverviewData().topHotspots.slice(0, 2).map((h) => ({ ...h, codeLines: 320, budgetStatus: 'within' })),
      topCeilings: [],
      metrics: { ...makeOverviewData().metrics, activeCeilingsCount: 0, debtRemaining: 0 },
    });

    const enHtml = renderPanels(cleanData, 'en');
    expect(enHtml).toContain('Most active files — all within budget');
    expect(enHtml).toContain('Zero legacy debt ceilings active');
    expect(enHtml).toContain('Enforced constitution');
    expect(enHtml).not.toContain('Showing ');

    const ruHtml = renderPanels(cleanData, 'ru');
    expect(ruHtml).toContain('Самые активные файлы — все в бюджете');
    expect(ruHtml).toContain('Строгие стандарты без потолков');
  });
});
