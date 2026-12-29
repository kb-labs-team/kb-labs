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
import type { OverviewResponse } from '../../../contracts/index.js';
import { OverviewAnatomyCard } from '../OverviewPreviewPanels';
import { OverviewView } from '../OverviewView';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    UILineChart: (props: { data?: Array<{ series?: string }> }) => {
      const series = Array.from(new Set((props.data ?? []).map((r) => r.series ?? ''))).join(',');
      return React.createElement('div', { 'data-testid': 'mock-line-chart', 'data-points': String(props.data?.length ?? 0) }, series);
    },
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

function makeOverview(overrides?: Partial<OverviewResponse>): OverviewResponse {
  return {
    meta: { scannedAt: '2026-12-29T15:00:00Z', isGitRepo: true, isShallowRepo: false, headSha: 'abcdef123456', branch: 'master', window: '30d', availableCommitsInWindow: 12, isPolicyDirty: false, isWorkspaceWritable: true, skippedProtectedFiles: 0 },
    providers: [{ id: 'builtin', displayName: 'Built-in', available: true, status: 'ready', activeCheckCount: 4 }],
    verdict: { tone: 'healthy', activeStandardsTotal: 10, standardsMet: 10, standardsBreached: 0, standardsUnderCeiling: 0, unavailableProviders: 0 },
    metrics: {
      prodLines: 30000, prodLinesDelta: 400, testLines: 21000, testLinesDelta: 250, docsLines: 900, configLines: 400,
      totalFiles: 200, prodFiles: 120, testFiles: 70, testToProdRatio: 0.7, testToProdRatioDelta: 0.01, filesOverBudget: 0,
      filesOverBudgetWarn: 0, filesOverBudgetError: 0, filesOverBudgetDelta: 0, debtRemaining: 0, debtInitialTotal: 0,
      debtBurnedPercent: null, activeCeilingsCount: 0,
    },
    trends: [
      { commitSha: '1111111', timestamp: '2026-12-10T10:00:00Z', label: 'Dec 10', prodLines: 29600, testLines: 20750, filesOverBudget: 1, debtRemaining: 2, violationsTotal: 2 },
      { commitSha: 'abcdef1', timestamp: '2026-12-29T15:00:00Z', label: 'Dec 29', prodLines: 30000, testLines: 21000, filesOverBudget: 0, debtRemaining: 0, violationsTotal: 0 },
    ],
    anatomyByZone: [{ id: 'core', label: 'Core', prodLines: 15000, testLines: 10000, packageCount: 5, deltaLines: 200 }],
    anatomyByLanguage: [{ language: 'TypeScript', prodLines: 25000, testLines: 18000, otherLines: 400, fileCount: 160, deltaLines: 500 }],
    topHotspots: [],
    allHotspotsWithinBudget: true,
    totalAttentionHotspots: 0,
    topCeilings: [],
    ...overrides,
  };
}

function renderNode(node: React.ReactElement, locale: SupportedStudioLocale = 'en'): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider value={{ pluginId: '@kb-labs/quality', projectId: 'p-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/locales' } }}>
          {node}
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

describe('OverviewView', () => {
  // case: S-475.5
  it('renders healthy, warning, error, and partial-providers verdicts plus 4-item MetricBand and growth/burndown controls', () => {
    const healthyHtml = renderNode(<OverviewView window="30d" data={makeOverview()} isLoading={false} isError={false} error={null} onRetry={() => {}} onNavigateTab={() => {}} />);
    expect(healthyHtml).toContain('10 of 10 active standards met');
    expect(healthyHtml).toContain('Production code');
    expect(healthyHtml).toContain('Test-to-prod ratio');
    expect(healthyHtml).toContain('Files over budget');
    expect(healthyHtml).toContain('Debt under ceiling');
    expect(healthyHtml).toContain('Code growth');
    expect(healthyHtml).toContain('Debt burn-down');
    expect(healthyHtml).toContain('Production lines,Test lines');

    const warningHtml = renderNode(<OverviewView window="30d" data={makeOverview({ verdict: { tone: 'warning', activeStandardsTotal: 10, standardsMet: 10, standardsBreached: 0, standardsUnderCeiling: 2, unavailableProviders: 0 } })} isLoading={false} isError={false} error={null} onRetry={() => {}} onNavigateTab={() => {}} />);
    expect(warningHtml).toContain('10 of 10 active standards met · 2 debt ceilings burning down');

    const errorHtml = renderNode(<OverviewView window="30d" data={makeOverview({ verdict: { tone: 'error', activeStandardsTotal: 10, standardsMet: 8, standardsBreached: 2, standardsUnderCeiling: 0, unavailableProviders: 0 } })} isLoading={false} isError={false} error={null} onRetry={() => {}} onNavigateTab={() => {}} />);
    expect(errorHtml).toContain('2 standards breached');
    expect(errorHtml).toContain('Review breaches →');

    const partialHtml = renderNode(<OverviewView window="30d" data={makeOverview({ verdict: { tone: 'warning', activeStandardsTotal: 8, standardsMet: 8, standardsBreached: 0, standardsUnderCeiling: 0, unavailableProviders: 1 } })} isLoading={false} isError={false} error={null} onRetry={() => {}} onNavigateTab={() => {}} />);
    expect(partialHtml).toContain('8 of 8 active standards met · 1 check provider unavailable');
    expect(partialHtml).toContain('Check providers →');
  });

  // case: S-475.5
  it('renders non-Git, shallow, and single-point chart states plus By zone and By language anatomy modes', () => {
    const nonGit = renderNode(<OverviewView window="30d" data={makeOverview({ meta: { ...makeOverview().meta, isGitRepo: false } })} isLoading={false} isError={false} error={null} onRetry={() => {}} onNavigateTab={() => {}} />);
    expect(nonGit).toContain('Historical trends require Git');
    expect(nonGit).toContain('By zone');
    expect(nonGit).toContain('By language');

    const shallowEmpty = renderNode(<OverviewView window="30d" data={makeOverview({ meta: { ...makeOverview().meta, isShallowRepo: true }, trends: [makeOverview().trends[0]!] })} isLoading={false} isError={false} error={null} onRetry={() => {}} onNavigateTab={() => {}} />);
    expect(shallowEmpty).toContain('Limited commit history in window');

    const singlePt = renderNode(<OverviewView window="30d" data={makeOverview({ trends: [makeOverview().trends[0]!] })} isLoading={false} isError={false} error={null} onRetry={() => {}} onNavigateTab={() => {}} />);
    expect(singlePt).toContain('Baseline commit recorded');

    const langAnatomy = renderNode(<OverviewAnatomyCard anatomyMode="language" anatomyRows={[{ id: 'TypeScript', label: 'TypeScript', subMeta: '160 files', prodLines: 25000, testLines: 18000, totalLines: 43000, deltaLines: 500 }]} onChangeMode={() => {}} />);
    expect(langAnatomy).toContain('TypeScript');
    expect(langAnatomy).toContain('160 files');
  });
});
