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
  DEFAULT_QUALITY_POLICY,
  DEFAULT_QUALITY_RUNTIME_SETTINGS,
  QUALITY_BASE_PATH,
  QUALITY_CONFIG_SECTION,
  QUALITY_ROUTES,
  type ArchitectureResponse,
  type AuditResponse,
  type HotspotsResponse,
  type OverviewResponse,
  type SettingsResponse,
  type StandardsResponse,
} from '../../contracts/index.js';
import QualityOverview from '../pages/QualityOverview';
import { StandardViolationsDrawer } from '../components/StandardViolationsDrawer';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(
  readFileSync(resolve(__dirname, '../../../locales/en.json'), 'utf8'),
) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(
  readFileSync(resolve(__dirname, '../../../locales/ru.json'), 'utf8'),
) as PluginI18nDictionaryV1;

const mockApiData = new Map<string, unknown>();
const mockApiErrors = new Map<string, Error>();
const requestedUrls: string[] = [];
let mockGrantedPermissions = new Set<string>(['*']);

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    // Render lightweight SSR-safe chart & drawer placeholders so portal/canvas primitives
    // are inspectable in Node Vitest without jsdom while preserving real props & children.
    UILineChart: (props: { data?: unknown[]; xField?: string; yField?: string }) =>
      React.createElement(
        'div',
        {
          'data-testid': 'mock-line-chart',
          'data-points': String(props.data?.length ?? 0),
        },
        `chart:${props.xField ?? ''}:${props.yField ?? ''}`,
      ),
    UIAreaChart: (props: { data?: unknown[]; xField?: string; yField?: string }) =>
      React.createElement(
        'div',
        {
          'data-testid': 'mock-area-chart',
          'data-points': String(props.data?.length ?? 0),
        },
        `area:${props.xField ?? ''}:${props.yField ?? ''}`,
      ),
    UIDrawer: (props: {
      open?: boolean;
      title?: React.ReactNode;
      footer?: React.ReactNode;
      children?: React.ReactNode;
    }) =>
      props.open
        ? React.createElement(
            'aside',
            { role: 'dialog', 'data-drawer-open': 'true' },
            React.createElement('header', null, props.title),
            React.createElement('div', null, props.children),
            props.footer ? React.createElement('footer', null, props.footer) : null,
          )
        : null,
    usePermissions: () => ({
      permissions: [...mockGrantedPermissions],
      hasPermission: (perm: string) => {
        if (mockGrantedPermissions.has('*')) {
          return true;
        }
        if (perm.includes(':')) {
          return mockGrantedPermissions.has(perm);
        }
        return mockGrantedPermissions.has(`plugin:@kb-labs/quality:${perm}`);
      },
    }),
    useData: (
      endpoint: string,
      options?: { enabled?: boolean; params?: Record<string, string | number | boolean> },
    ) => {
      if (options?.enabled === false) {
        return {
          data: undefined,
          isLoading: false,
          isError: false,
          error: null,
          isFetching: false,
          refetch: async () => undefined,
        };
      }
      requestedUrls.push(endpoint);
      const err = mockApiErrors.get(endpoint) ?? null;
      if (err) {
        return {
          data: undefined,
          isLoading: false,
          isError: true,
          error: err,
          isFetching: false,
          refetch: async () => undefined,
        };
      }
      return {
        data: mockApiData.get(endpoint),
        isLoading: !mockApiData.has(endpoint),
        isError: false,
        error: null,
        isFetching: false,
        refetch: async () => mockApiData.get(endpoint),
      };
    },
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
      if (!params) {
        return tpl;
      }
      const res = formatIcuMessage(tpl, params, locale);
      return res.ok ? res.text : tpl;
    },
    getCachedPluginDictionary: (_scope, targetLocale) =>
      targetLocale === 'ru' ? RU_DICT : EN_DICT,
    loadPluginDictionary: async (_scope, targetLocale) =>
      targetLocale === 'ru' ? RU_DICT : EN_DICT,
  };
}

function renderQuality(search = '', locale: SupportedStudioLocale = 'en'): string {
  const fullEntry = `/p/quality${search}`;
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[fullEntry]}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider
          value={{
            pluginId: '@kb-labs/quality',
            projectId: 'proj-1',
            i18n: {
              locales: ['en', 'ru'],
              revision: 'v2',
              resourcesBaseUrl: '/plugins/@kb-labs/quality/locales',
            },
          }}
        >
          <QualityOverview initialSearch={search} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

function makeSampleOverview(overrides?: Partial<OverviewResponse>): OverviewResponse {
  return {
    meta: {
      scannedAt: '2026-12-29T15:30:00Z',
      isGitRepo: true,
      isShallowRepo: false,
      headSha: 'a1b2c3d4e5f60718',
      branch: 'master',
      window: '30d',
      availableCommitsInWindow: 42,
      skippedProtectedFiles: 0,
    },
    providers: [
      {
        id: 'builtin',
        displayName: 'Built-in telemetry',
        available: true,
        status: 'ready',
        activeCheckCount: 4,
      },
      {
        id: 'devkit',
        displayName: 'kb-devkit',
        available: true,
        status: 'ready',
        activeCheckCount: 12,
      },
      {
        id: 'knip',
        displayName: 'Knip',
        available: true,
        status: 'ready',
        activeCheckCount: 4,
        lastCheckedAt: '2026-12-29T15:25:00Z',
      },
    ],
    verdict: {
      tone: 'healthy',
      activeStandardsTotal: 16,
      standardsMet: 16,
      standardsBreached: 0,
      standardsUnderCeiling: 2,
      unavailableProviders: 0,
    },
    metrics: {
      prodLines: 48250,
      prodLinesDelta: 1240,
      testLines: 32810,
      testLinesDelta: 910,
      docsLines: 4100,
      configLines: 1850,
      totalFiles: 412,
      prodFiles: 250,
      testFiles: 140,
      testToProdRatio: 0.68,
      testToProdRatioDelta: 0.02,
      filesOverBudget: 3,
      filesOverBudgetWarn: 2,
      filesOverBudgetError: 1,
      filesOverBudgetDelta: -1,
      debtRemaining: 3,
      debtInitialTotal: 10,
      debtBurnedPercent: 70,
      activeCeilingsCount: 2,
    },
    trends: [
      {
        commitSha: '1111111',
        timestamp: '2026-12-10T10:00:00Z',
        label: 'Dec 10',
        prodLines: 47010,
        testLines: 31900,
        filesOverBudget: 4,
        debtRemaining: 5,
        violationsTotal: 5,
      },
      {
        commitSha: 'a1b2c3d',
        timestamp: '2026-12-29T15:00:00Z',
        label: 'Dec 29',
        prodLines: 48250,
        testLines: 32810,
        filesOverBudget: 3,
        debtRemaining: 3,
        violationsTotal: 3,
      },
    ],
    anatomyByZone: [
      {
        id: 'core',
        label: 'Core',
        prodLines: 14200,
        testLines: 11000,
        packageCount: 8,
        deltaLines: 320,
      },
      {
        id: 'plugins',
        label: 'Plugins',
        prodLines: 22050,
        testLines: 15810,
        packageCount: 14,
        deltaLines: 920,
      },
    ],
    anatomyByLanguage: [
      {
        language: 'TypeScript',
        prodLines: 41000,
        testLines: 29000,
        otherLines: 1200,
        fileCount: 360,
        deltaLines: 1800,
      },
      {
        language: 'Go',
        prodLines: 7250,
        testLines: 3810,
        otherLines: 200,
        fileCount: 52,
        deltaLines: 350,
      },
    ],
    topHotspots: Array.from({ length: 7 }, (_, idx) => ({
      path: `plugins/agents/src/core/runner-${idx + 1}.ts`,
      role: 'prod' as const,
      language: 'TypeScript',
      zoneId: 'plugins',
      zoneLabel: 'Plugins',
      packageName: '@kb-labs/agents',
      codeLines: 940 - idx * 30,
      commentLines: 45,
      blankLines: 60,
      budgetWarn: 600,
      budgetError: 900,
      budgetStatus: idx === 0 ? ('error' as const) : ('warn' as const),
      commits: 19 - idx,
      fixCommits: 4,
      linesAdded: 410,
      linesDeleted: 190,
      netDelta: 220,
      maxIndent: 7,
      p95Indent: 4,
      deepLinesCount: 18,
      pressureScore: 88 - idx * 5,
      trend: 'rising' as const,
      reasons: ['Exceeds 900-line hard budget', 'High 30d commit churn'],
      agentBrief: '### Refactor runner-1.ts\nExtract step executor into dedicated module.',
    })),
    allHotspotsWithinBudget: false,
    totalAttentionHotspots: 7,
    topCeilings: [
      {
        standardId: 'budgets:prod-file-error',
        title: 'Production file hard budget',
        domain: 'modularity',
        provider: 'builtin',
        currentCount: 3,
        ceilingCount: 10,
        initialCount: 14,
        status: 'burning-down',
      },
      {
        standardId: 'devkit:circular-deps',
        title: 'Zero circular package dependencies',
        domain: 'architecture',
        provider: 'devkit',
        currentCount: 0,
        ceilingCount: 4,
        initialCount: 4,
        status: 'zero-reached',
      },
      {
        standardId: 'external:eslint-legacy',
        title: 'Legacy ESLint burnlist',
        domain: 'conventions',
        provider: 'external-ratchet',
        currentCount: 19,
        ceilingCount: 19,
        initialCount: 28,
        status: 'burning-down',
      },
    ],
    ...overrides,
  };
}

describe('Quality Studio v2 UI & EN/RU Localization (S-475.5)', () => {
  beforeEach(() => {
    mockApiData.clear();
    mockApiErrors.clear();
    requestedUrls.length = 0;
    mockGrantedPermissions = new Set(['*']);
    mockApiData.set(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.OVERVIEW}`, makeSampleOverview());
  });

  // case: S-475.5
  it('maintains 1:1 EN/RU locale dictionary parity, canonical Russian glossary, and 3-form ICU plurals', () => {
    const enUiKeys = Object.keys(EN_DICT.ui ?? {}).sort();
    const ruUiKeys = Object.keys(RU_DICT.ui ?? {}).sort();
    expect(ruUiKeys).toEqual(enUiKeys);

    const enErrorKeys = Object.keys(EN_DICT.errors ?? {}).sort();
    const ruErrorKeys = Object.keys(RU_DICT.errors ?? {}).sort();
    expect(ruErrorKeys).toEqual(enErrorKeys);

    const ruSerialized = JSON.stringify(RU_DICT);
    expect(ruSerialized).toContain('Потолки техдолга');
    expect(ruSerialized).toContain('Горячие точки');
    expect(ruSerialized).toContain('Основной код');
    expect(ruSerialized).toContain('Тесты к прод-коду');
    expect(ruSerialized).toContain('Встроенный анализатор');
    expect(ruSerialized).toContain('Внешний потолок');
    expect(ruSerialized).toContain('Без связей внутри');
    expect(ruSerialized).toContain('Скопировать бриф агенту');
    expect(ruSerialized).not.toMatch(/защёлк/i);
    expect(ruSerialized).not.toMatch(/зоны риска/i);

    const pluralTpl = RU_DICT.ui?.['hotspots.table.nestingLevels'] ?? '';
    expect(formatIcuMessage(pluralTpl, { count: 1 }, 'ru').text).toBe('1 уровень');
    expect(formatIcuMessage(pluralTpl, { count: 3 }, 'ru').text).toBe('3 уровня');
    expect(formatIcuMessage(pluralTpl, { count: 7 }, 'ru').text).toBe('7 уровней');

    const fixesTplEn = EN_DICT.ui?.['hotspots.table.commitsWithFixes'] ?? '';
    expect(formatIcuMessage(fixesTplEn, { commits: 1, fixes: 1 }, 'en').text).toBe(
      '1 commit · 1 fix',
    );
    expect(formatIcuMessage(fixesTplEn, { commits: 4, fixes: 3 }, 'en').text).toBe(
      '4 commits · 3 fixes',
    );

    const fixesTplRu = RU_DICT.ui?.['hotspots.table.commitsWithFixes'] ?? '';
    expect(formatIcuMessage(fixesTplRu, { commits: 2, fixes: 1 }, 'ru').text).toBe(
      '2 коммита · 1 испр.',
    );
  });

  it('renders populated Overview in EN and RU with Historical trends, over-budget hint, Showing X of Y footer, shrink-only burnlist meter, and 0 primary CTAs', () => {
    const enHtml = renderQuality('', 'en');
    expect(enHtml).toContain('Quality');
    expect(enHtml).toContain('16 of 16 active standards met · 2 debt ceilings burning down');
    expect(enHtml).toContain('a1b2c3d');
    expect(enHtml).toContain('Production code');
    expect(enHtml).toContain('Test-to-prod ratio');
    expect(enHtml).toContain('0.68×');
    expect(enHtml).toContain('Files over budget');
    expect(enHtml).toContain('1 over limit · 2 warning');
    expect(enHtml).toContain('Debt under ceiling');
    expect(enHtml).toContain('Historical trends');
    expect(enHtml).toContain('Codebase anatomy');
    expect(enHtml).toContain('Built-in engine');
    expect(enHtml).toContain('0 of 4 · Ready to lock strict');
    expect(enHtml).toContain('3 of 10 under ceiling');
    expect(enHtml).toContain('19 of 28 initial');
    expect(enHtml).toContain('Showing 5 of 7');
    // Max 5 rows rendered in preview even though API returned 7
    expect(enHtml).toContain('runner-1.ts');
    expect(enHtml).toContain('runner-5.ts');
    expect(enHtml).not.toContain('runner-6.ts');
    // Overview must have 0 primary CTA buttons
    expect(enHtml).not.toContain('ant-btn-primary');

    const ruHtml = renderQuality('', 'ru');
    expect(ruHtml).toContain('Качество');
    expect(ruHtml).toContain('Основной код');
    expect(ruHtml).toContain('Тесты к прод-коду');
    expect(ruHtml).toContain('Файлы сверх бюджета');
    expect(ruHtml).toContain('1 сверх лимита · 2 предупр.');
    expect(ruHtml).toContain('Динамика');
    expect(ruHtml).toContain('Потолки техдолга');
    expect(ruHtml).toContain('Горячие точки');
    expect(ruHtml).toContain('Встроенный анализатор');
    expect(ruHtml).toContain('Внешний потолок');
    expect(ruHtml).toContain('Показано 5 из 7');
    expect(ruHtml).toContain('3 из 10 под потолком');
    expect(ruHtml).toContain('19 из 28 исх.');
    // Built-in & devkit standard titles on RU Overview must be localized with zero English leaks
    expect(ruHtml).toContain('Жёсткий лимит файлов основного кода');
    expect(ruHtml).toContain('Отсутствие циклических зависимостей пакетов');
    expect(ruHtml).not.toContain('Production file hard budget');
    expect(ruHtml).not.toContain('Zero circular package dependencies');
    expect(ruHtml).toContain(
      'Соблюдено 16 из 16 активных стандартов · снижаются 2 потолка техдолга',
    );
  });

  it('never claims All standards met when an optional provider is unavailable, fixes 0 active ceilings double-zero, and degrades honestly for non-Git directories', () => {
    mockApiData.set(
      `${QUALITY_BASE_PATH}${QUALITY_ROUTES.OVERVIEW}`,
      makeSampleOverview({
        meta: {
          scannedAt: '2026-12-29T15:30:00Z',
          isGitRepo: false,
          isShallowRepo: false,
          window: '30d',
          availableCommitsInWindow: 0,
          skippedProtectedFiles: 1,
        },
        providers: [
          {
            id: 'builtin',
            displayName: 'Built-in telemetry',
            available: true,
            status: 'ready',
            activeCheckCount: 4,
          },
          {
            id: 'knip',
            displayName: 'Knip',
            available: false,
            status: 'unavailable',
            reason: 'No knip configuration found in workspace.',
            activeCheckCount: 0,
          },
        ],
        verdict: {
          tone: 'warning',
          activeStandardsTotal: 4,
          standardsMet: 4,
          standardsBreached: 0,
          standardsUnderCeiling: 0,
          unavailableProviders: 1,
        },
        metrics: {
          ...makeSampleOverview().metrics,
          activeCeilingsCount: 0,
          debtRemaining: 0,
        },
        topCeilings: [],
      }),
    );

    const html = renderQuality('', 'en');
    expect(html).toContain('Current snapshot');
    expect(html).toContain('4 of 4 active standards met · 1 check provider unavailable');
    expect(html).toContain('Check providers →');
    expect(html).not.toContain('.kb/quality.json');
    expect(html).toContain('Historical trends require Git');
    expect(html).toContain('Zero legacy debt ceilings active');
    expect(html).toContain('Enforced constitution');
    expect(html).not.toContain('0 0 active ceilings');
  });

  it('renders Architecture Topological Layer Stack, omits 0 packages, distinguishes layer 0 vs higher-layer leaf copy, and supports Zone Focus Mode', () => {
    const archData: ArchitectureResponse = {
      meta: makeSampleOverview().meta,
      source: 'devkit',
      configured: true,
      zones: [
        {
          id: 'core',
          label: 'Core',
          layer: 0,
          packageCount: 0,
          packages: [],
          prodLines: 12000,
          testLines: 8000,
          isolateSiblings: false,
          forbidNodeBuiltins: true,
          allowedTargets: [],
          forbiddenTargets: ['plugins', 'studio'],
          outboundEdges: [],
          siblingBreachCount: 0,
          siblingCeilingCount: 0,
        },
        {
          id: 'sdk',
          label: 'SDK',
          layer: 1,
          packageCount: 3,
          packages: ['@kb-labs/sdk'],
          prodLines: 5400,
          testLines: 4100,
          isolateSiblings: false,
          forbidNodeBuiltins: false,
          allowedTargets: [],
          forbiddenTargets: ['plugins'],
          outboundEdges: [],
          siblingBreachCount: 0,
          siblingCeilingCount: 0,
        },
        {
          id: 'plugins',
          label: 'Plugins',
          layer: 2,
          packageCount: 12,
          packages: ['@kb-labs/quality', '@kb-labs/qa'],
          prodLines: 24500,
          testLines: 16200,
          isolateSiblings: true,
          forbidNodeBuiltins: false,
          allowedTargets: ['sdk'],
          forbiddenTargets: ['core'],
          outboundEdges: [
            {
              targetZoneId: 'sdk',
              targetLabel: 'SDK',
              importCount: 42,
              legality: 'allowed',
              violationCount: 0,
              ceilingCount: 0,
            },
            {
              targetZoneId: 'core',
              targetLabel: 'Core',
              importCount: 1,
              legality: 'breached',
              violationCount: 1,
              ceilingCount: 0,
            },
          ],
          siblingBreachCount: 0,
          siblingCeilingCount: 2,
        },
      ],
      breaches: [
        {
          id: 'b-1',
          kind: 'zone-boundary',
          standardId: 'devkit:zone-boundaries',
          fromZoneId: 'plugins',
          fromZoneLabel: 'Plugins',
          toZoneId: 'core',
          toZoneLabel: 'Core',
          fromPackage: '@kb-labs/legacy',
          toPackage: '@kb-labs/core-runtime',
          file: 'plugins/legacy/src/index.ts',
          line: 14,
          specifier: '@kb-labs/core-runtime',
          status: 'breached',
          message: 'Plugins must import through @kb-labs/sdk instead of Core internals.',
          hint: 'Replace direct core import with @kb-labs/sdk contract.',
        },
      ],
      cycles: [],
    };
    mockApiData.set(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.ARCHITECTURE}`, archData);

    const focusedEn = renderQuality('?tab=architecture&zone=plugins', 'en');
    expect(focusedEn).toContain('Topological layer stack');
    expect(focusedEn).toContain('Focused on Plugins');
    expect(focusedEn).toContain('Isolated siblings');
    expect(focusedEn).toContain('No Node built-ins');
    expect(focusedEn).toContain('Foundation leaf (no internal dependencies)');
    expect(focusedEn).toContain('No internal zone imports');
    expect(focusedEn).not.toContain('0 packages');
    expect(focusedEn).toContain('↛ Core · 1 breach');
    expect(focusedEn).toContain('↻ Sibling · 2 under ceiling');
    expect(focusedEn).toContain('Allowed target');
    expect(focusedEn).toContain('Breached');
    expect(focusedEn).toContain('plugins/legacy/src/index.ts:14');

    const focusedRu = renderQuality('?tab=architecture&zone=plugins', 'ru');
    expect(focusedRu).toContain('Без связей внутри');
    expect(focusedRu).toContain('Без Node API');
    expect(focusedRu).toContain('Без импортов других зон');
    expect(focusedRu).not.toContain('0 пакетов');
    expect(focusedRu).toContain('Фундамент → Потребители');
    expect(focusedRu).toContain('Разрешённая цель');
  });

  it('renders Hotspots with URL search query sync, deduplicated zone/dir, and localized decomposition signals in FileInspectorDrawer', () => {
    const sampleFile = {
      ...makeSampleOverview().topHotspots[0]!,
      path: 'src/runner-1.ts',
      zoneId: 'src',
      zoneLabel: 'src',
    };
    const hotspotsData: HotspotsResponse = {
      meta: {
        ...makeSampleOverview().meta,
        isGitRepo: false,
      },
      zones: [{ id: 'src', label: 'src' }],
      items: [
        {
          ...sampleFile,
          history: [
            { timestamp: '2026-12-29T09:15:00Z', label: 'Dec 29', codeLines: 880 },
            { timestamp: '2026-12-29T14:40:00Z', label: 'Dec 29', codeLines: 940 },
          ],
        },
      ],
      totalCount: 1,
    };
    mockApiData.set(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.HOTSPOTS}`, hotspotsData);

    const enHtml = renderQuality(
      `?tab=hotspots&q=runner-1&file=${encodeURIComponent(sampleFile.path)}`,
      'en',
    );
    expect(enHtml).toContain('Non-Git snapshot — sorted by line and nesting budgets');
    expect(enHtml).not.toContain('src · src');
    expect(enHtml).toContain('7 levels');
    expect(enHtml).toContain('18 deep lines');
    expect(enHtml).toContain('Churn rising ↑');
    expect(enHtml).toContain('Exceeds 900-line hard limit');
    expect(enHtml).toContain('Nesting depth 7 (18 deep lines)');
    expect(enHtml).toContain('Agent refactoring brief');
    expect(enHtml).toContain('Copy agent brief');
    expect(enHtml).toContain('Extract step executor into dedicated module.');

    const ruHtml = renderQuality(
      `?tab=hotspots&q=runner-1&file=${encodeURIComponent(sampleFile.path)}`,
      'ru',
    );
    expect(ruHtml).toContain('Превышен лимит в 900 строк');
    expect(ruHtml).toContain('Вложенность 7 (18 глубоких строк)');
    expect(ruHtml).not.toContain('Exceeds 900-line hard budget');
    expect(ruHtml).not.toContain('High 30d commit churn');
  });

  it('enforces Standards RBAC (developer can Lock strict (0)), deep-links ?standard= drawer with zero CLI flags, and renders 100% native Russian titles & provider reasons', () => {
    const standardsData: StandardsResponse = {
      meta: makeSampleOverview().meta,
      providers: [
        {
          id: 'builtin',
          displayName: 'Built-in telemetry',
          available: true,
          status: 'ready',
          activeCheckCount: 4,
        },
        {
          id: 'devkit',
          displayName: 'kb-devkit',
          available: false,
          status: 'unavailable',
          reason: 'No devkit.yaml found in workspace root.',
          activeCheckCount: 0,
        },
        {
          id: 'knip',
          displayName: 'Knip',
          available: false,
          status: 'unavailable',
          reason: 'No knip configuration found in workspace.',
          activeCheckCount: 0,
        },
      ],
      standards: [
        {
          id: 'budgets:prod-file-error',
          domain: 'modularity',
          title: 'Production files under 900 lines',
          rationale: 'Keep modules focused so humans and agents reason locally.',
          provider: 'builtin',
          enforcement: 'ceiling',
          status: 'under-ceiling',
          currentCount: 6,
          ceilingCount: 10,
          initialCount: 14,
          newBreachCount: 0,
          canFreeze: false,
          canTighten: true,
          canLockStrict: false,
          violations: [
            {
              key: 'plugins/agents/src/core/runner-1.ts',
              kind: 'file',
              path: 'plugins/agents/src/core/runner-1.ts',
              underCeiling: true,
              message: '940 code lines (limit 900)',
              hint: 'Split orchestration helpers into dedicated module.',
            },
          ],
          agentBrief: '### Tighten prod-file-error\nDecompose runner-1.ts below 900 lines.',
        },
        {
          id: 'arch:zone-boundaries',
          domain: 'architecture',
          title: 'Architectural zone boundaries',
          rationale: 'Enforces topological dependency direction.',
          provider: 'builtin',
          enforcement: 'ceiling',
          status: 'under-ceiling',
          currentCount: 0,
          ceilingCount: 3,
          initialCount: 3,
          newBreachCount: 0,
          canFreeze: false,
          canTighten: false,
          canLockStrict: true,
          violations: [],
          agentBrief: 'All zone breaches resolved — ready to lock strict (0).',
        },
        {
          id: 'diff-guard:no-console',
          domain: 'conventions',
          title: ' custom-no-console ',
          rationale: 'Use structured logger.',
          provider: 'diff-guard',
          enforcement: 'diff-only',
          status: 'diff-only',
          currentCount: 0,
          ceilingCount: null,
          initialCount: null,
          newBreachCount: 0,
          canFreeze: false,
          canTighten: false,
          canLockStrict: false,
          violations: [],
          agentBrief: 'Replace console.log with ILogger.',
        },
      ],
    };
    mockApiData.set(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.STANDARDS}`, standardsData);

    // 1) Viewer: read-only, zero mutation buttons, updated Enforced filter label (without "(0)")
    mockGrantedPermissions = new Set(['plugin:@kb-labs/quality:access']);
    const viewerHtml = renderQuality('?tab=standards', 'en');
    expect(viewerHtml).toContain('Enforced');
    expect(viewerHtml).not.toContain('Enforced (0)');
    // Because arch:zone-boundaries is present in architecture domain, unavailable optional kb-devkit banner is suppressed
    expect(viewerHtml).not.toContain('No devkit.yaml found in workspace root.');
    expect(viewerHtml).not.toContain('Tighten (10 → 6)');
    expect(viewerHtml).not.toContain('Lock strict (0)');

    // 2) Developer (ratchet-tighten): CAN tighten downward AND CAN lock a 0-remaining ceiling to strict (0), cannot freeze new ceilings
    mockGrantedPermissions = new Set([
      'plugin:@kb-labs/quality:access',
      'plugin:@kb-labs/quality:ratchet-tighten',
    ]);
    const devHtml = renderQuality(
      '?tab=standards&filter=under-ceiling&standard=budgets%3Aprod-file-error',
      'en',
    );
    expect(devHtml).toContain('Tighten (10 → 6)');
    expect(devHtml).toContain('Lock strict (0)');
    expect(devHtml).toContain('data-drawer-open="true"');
    expect(devHtml).toContain('Decompose runner-1.ts below 900 lines.');
    // Zero CLI flags leaked in drawer
    expect(devHtml).not.toContain('pnpm kb quality');
    expect(devHtml).not.toContain('--mode tighten');
    expect(devHtml).not.toContain('--standard');

    // 3) Russian localization on Standards: zero mixed EN/RU standard titles, provider reasons, or duplicate provenance
    const ruStandardsHtml = renderQuality('?tab=standards', 'ru');
    expect(ruStandardsHtml).toContain('Строгие');
    expect(ruStandardsHtml).not.toContain('Строгие (0)');
    expect(ruStandardsHtml).toContain('Файлы основного кода до 900 строк');
    expect(ruStandardsHtml).toContain('Границы импортов между архитектурными зонами');
    expect(ruStandardsHtml).toContain('В рабочей области не найдена конфигурация Knip.');
    expect(ruStandardsHtml).toContain('Diff-фильтр');
    expect(ruStandardsHtml).toContain('Только новый код');
    expect(ruStandardsHtml).not.toContain('Защита нового кода · Защита нового кода');
    expect(ruStandardsHtml).not.toContain('Production files under 900 lines');
    expect(ruStandardsHtml).not.toContain('No knip configuration found in workspace.');

    // 4) StandardViolationsDrawer standalone render in RU with Knip symbol & zero CLI leak
    const knipStandard = {
      id: 'knip:exports',
      domain: 'hygiene' as const,
      title: 'Unused exported symbols',
      rationale: 'Dead exports obscure public module contracts.',
      provider: 'knip' as const,
      enforcement: 'strict' as const,
      status: 'breached' as const,
      currentCount: 1,
      ceilingCount: null,
      initialCount: null,
      newBreachCount: 1,
      canFreeze: true,
      canTighten: false,
      canLockStrict: false,
      violations: [
        {
          key: 'exp-1',
          kind: 'export' as const,
          path: 'plugins/quality/src/legacy.ts',
          line: 22,
          symbol: 'obsoleteHelper',
          underCeiling: false,
          message: 'Unused exported function obsoleteHelper',
        },
      ],
      agentBrief: 'Remove unused obsoleteHelper export.',
    };
    const drawerHtml = renderToStaticMarkup(
      <StudioLocaleProvider value={createLocaleContext('ru')}>
        <PluginScopeProvider
          value={{
            pluginId: '@kb-labs/quality',
            projectId: 'proj-1',
            i18n: {
              locales: ['en', 'ru'],
              revision: 'v2',
              resourcesBaseUrl: '/plugins/@kb-labs/quality/locales',
            },
          }}
        >
          <StandardViolationsDrawer
            standard={knipStandard}
            canTighten
            onClose={() => {}}
          />
        </PluginScopeProvider>
      </StudioLocaleProvider>,
    );
    expect(drawerHtml).toContain('Неиспользуемые экспортируемые символы');
    expect(drawerHtml).toContain('Символ: obsoleteHelper');
    expect(drawerHtml).toContain('Бриф на рефакторинг для агента');
    expect(drawerHtml).toContain('Скопировать бриф агенту');
    expect(drawerHtml).not.toContain('Unused exported symbols');
    expect(drawerHtml).not.toContain('pnpm kb quality');
  });

  it('gates ?view=settings for non-admins and renders Ready provider mark, active preset aria-pressed, and zone metadata tags for admins', () => {
    const settingsPayload: SettingsResponse = {
      meta: {
        ...makeSampleOverview().meta,
      },
      policy: {
        ...DEFAULT_QUALITY_POLICY,
        budgets: {
          ...DEFAULT_QUALITY_POLICY.budgets,
          prodFileLines: { warn: 600, error: 900 },
        },
        zones: [
          {
            id: 'core',
            label: 'Core',
            layer: 0,
            globs: ['core/**'],
            isolateSiblings: true,
            forbidNodeBuiltins: true,
          },
        ],
      },
      runtimeSettings: DEFAULT_QUALITY_RUNTIME_SETTINGS,
      providers: [
        ...makeSampleOverview().providers,
        {
          id: 'knip',
          displayName: 'Knip',
          available: false,
          status: 'unavailable',
          reason: 'No knip configuration found in workspace.',
          activeCheckCount: 0,
        },
      ],
      hasCustomConfig: true,
      configSection: QUALITY_CONFIG_SECTION,
    };
    mockApiData.set(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.SETTINGS}`, settingsPayload);

    // Non-admin visiting ?view=settings sees calm read-only empty state and does not fetch /settings
    mockGrantedPermissions = new Set([
      'plugin:@kb-labs/quality:access',
      'plugin:@kb-labs/quality:ratchet-tighten',
    ]);
    requestedUrls.length = 0;
    const nonAdminHtml = renderQuality('?view=settings', 'en');
    expect(nonAdminHtml).toContain('Quality policies are managed by project admins');
    expect(nonAdminHtml).toContain('View active standards');
    expect(requestedUrls).not.toContain(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.SETTINGS}`);

    // Admin sees all 4 governance sections, kb.config.jsonc provenance, Ready status mark, active preset aria-pressed, zone tags, and RU translations
    mockGrantedPermissions = new Set(['plugin:@kb-labs/quality:manage']);
    const adminEnHtml = renderQuality('?view=settings', 'en');
    expect(adminEnHtml).toContain('Plugin configuration (kb.config.jsonc → plugins.quality)');
    expect(adminEnHtml).not.toContain('.kb/quality.json');
    expect(adminEnHtml).toContain('Ready');
    expect(adminEnHtml).toContain('aria-pressed="true"');
    expect(adminEnHtml).toContain('Layer 0');
    expect(adminEnHtml).toContain('Isolated siblings');
    expect(adminEnHtml).toContain('No Node built-ins');
    expect(adminEnHtml).not.toContain('Unsaved changes');

    const adminRuHtml = renderQuality('?view=settings', 'ru');
    expect(adminRuHtml).toContain('Настройки плагина (kb.config.jsonc → plugins.quality)');
    expect(adminRuHtml).toContain('Активен');
    expect(adminRuHtml).toContain('Слой 0');
    expect(adminRuHtml).toContain('Без Node API');
    expect(adminRuHtml).toContain('В рабочей области не найдена конфигурация Knip.');
    expect(adminRuHtml).not.toContain('No knip configuration found in workspace.');
  });

  it('renders UIErrorState with Retry CTA when Overview, Standards, or Settings endpoints fail', () => {
    mockApiData.clear();
    mockApiErrors.set(
      `${QUALITY_BASE_PATH}${QUALITY_ROUTES.OVERVIEW}`,
      new Error('Telemetry daemon unreachable'),
    );
    const overviewErrHtml = renderQuality('', 'en');
    expect(overviewErrHtml).toContain('Could not load quality overview');
    expect(overviewErrHtml).toContain('Telemetry daemon unreachable');
    expect(overviewErrHtml).toContain('Retry');

    mockApiErrors.set(
      `${QUALITY_BASE_PATH}${QUALITY_ROUTES.STANDARDS}`,
      new Error('Standards store timeout'),
    );
    const standardsErrHtml = renderQuality('?tab=standards', 'ru');
    expect(standardsErrHtml).toContain('Не удалось загрузить инженерные стандарты');
    expect(standardsErrHtml).toContain('Повторить');

    mockApiErrors.set(
      `${QUALITY_BASE_PATH}${QUALITY_ROUTES.SETTINGS}`,
      new Error('Policy read failed'),
    );
    const settingsErrHtml = renderQuality('?view=settings', 'en');
    expect(settingsErrHtml).toContain('Could not load quality settings');
    expect(settingsErrHtml).toContain('Retry');
  });

  it('renders UISkeletonDashboard cleanly while initial telemetry is loading and suppresses window segmented flash', () => {
    mockApiData.clear();
    const loadingHtml = renderQuality('', 'en');
    expect(loadingHtml).toContain('data-ui="skeleton"');
    expect(loadingHtml).not.toContain('90d');
  });

  // case: S-475.8
  it('wires Audit as the 5th tab and renders localized pass-through audit report', () => {
    const auditPayload: AuditResponse = {
      status: 'ready',
      available: true,
      checkedAt: '2026-12-30T10:00:00Z',
      scannedSha: 'deadbeef12345678',
      cached: false,
      ok: false,
      strict: false,
      detectors: [
        {
          id: 'dead-checks',
          status: 'clean',
          errors: 0,
          warnings: 0,
          info: 0,
          baselined: 0,
          findings: [],
        },
        {
          id: 'uncovered-surface',
          status: 'clean',
          errors: 0,
          warnings: 0,
          info: 0,
          baselined: 0,
          findings: [],
        },
        {
          id: 'zone-drift',
          status: 'error',
          errors: 1,
          warnings: 0,
          info: 0,
          baselined: 0,
          findings: [
            {
              id: 'AUDIT_ZONE_DRIFT',
              detector: 'zone-drift',
              severity: 'error',
              target: 'devkit.yaml',
              file: 'devkit.yaml',
              line: 42,
              message: 'Zone glob matches zero workspace packages.',
              fix: 'Update zone glob in devkit.yaml.',
              fingerprint: 'sha256:abc123',
              baselined: false,
            },
          ],
        },
        {
          id: 'ci-semantics',
          status: 'clean',
          errors: 0,
          warnings: 0,
          info: 0,
          baselined: 0,
          findings: [],
        },
      ],
      findings: [
        {
          id: 'AUDIT_ZONE_DRIFT',
          detector: 'zone-drift',
          severity: 'error',
          target: 'devkit.yaml',
          file: 'devkit.yaml',
          line: 42,
          message: 'Zone glob matches zero workspace packages.',
          fix: 'Update zone glob in devkit.yaml.',
          fingerprint: 'sha256:abc123',
          baselined: false,
        },
      ],
      staleBaselineEntries: [],
      summary: {
        total: 1,
        errors: 1,
        warnings: 0,
        info: 0,
        baselined: 0,
        staleBaseline: 0,
        detectorsTotal: 4,
        detectorsClean: 3,
        byDetector: {
          'dead-checks': 0,
          'uncovered-surface': 0,
          'zone-drift': 1,
          'ci-semantics': 0,
        },
      },
    };
    mockApiData.set(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.AUDIT}`, auditPayload);

    const enHtml = renderQuality('?tab=audit', 'en');
    expect(enHtml).toContain('Audit');
    expect(enHtml).toContain('Unused checks');
    expect(enHtml).toContain('Repository coverage');
    expect(enHtml).toContain('Zone alignment');
    expect(enHtml).toContain('CI consistency');
    expect(enHtml).not.toContain('AUDIT_ZONE_DRIFT');
    expect(enHtml).toContain('1 active');
    expect(enHtml).not.toContain('pnpm kb quality');

    const ruHtml = renderQuality('?tab=audit', 'ru');
    expect(ruHtml).toContain('Аудит');
    expect(ruHtml).toContain('Неиспользуемые проверки');
    expect(ruHtml).toContain('Покрытие репозитория');
    expect(ruHtml).toContain('Согласованность зон');
    expect(ruHtml).toContain('Согласованность CI');
    expect(ruHtml).not.toContain('Мета-аудит');
    expect(ruHtml).not.toContain('Чистые детекторы');
    expect(ruHtml).not.toContain('в базе');
    expect(ruHtml).not.toContain('объект');
    expect(ruHtml).not.toContain('pnpm kb quality');
  });
});
