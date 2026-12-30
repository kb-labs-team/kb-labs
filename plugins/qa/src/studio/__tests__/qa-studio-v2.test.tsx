import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SdkStudio from '@kb-labs/sdk/studio';
import type { PluginI18nDictionaryV1 } from '@kb-labs/sdk/studio';
import type {
  QAOverviewCounts,
  QAOverviewResponse,
  QAProposal,
  QAProposalsResponse,
  QAModuleSummary,
  QARunsResponse,
} from '../../contracts/index.js';

const {
  fetchStudioPluginDataMock,
  useDataMock,
  hasPermissionMock,
} = vi.hoisted(() => ({
  fetchStudioPluginDataMock: vi.fn(),
  useDataMock: vi.fn(),
  hasPermissionMock: vi.fn<(_slug: string) => boolean>(() => false),
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof SdkStudio>();
  return {
    ...actual,
    fetchStudioPluginData: (...args: unknown[]) => fetchStudioPluginDataMock(...args),
    useData: (...args: unknown[]) => useDataMock(...args),
    usePermissions: () => ({
      permissions: new Set<string>(),
      hasPermission: (slug: string) => hasPermissionMock(slug),
    }),
    useProjectScope: () => 'proj_test',
    usePluginScope: () => ({ pluginId: '@kb-labs/qa', projectId: 'proj_test' }),
    useContainerSize: () => ({ ref: { current: null }, width: 1200, height: 800 }),
    useMediaQuery: () => false,
    useKeyboardList: () => ({
      onKeyDown: () => undefined,
      getItemProps: () => ({ tabIndex: 0 }),
    }),
    usePluginI18n: () => ({
      locale: 'en',
      t: (key: string, params?: Record<string, string | number>, fallback?: string) => {
        const base = fallback ?? key;
        if (!params) {
          return base;
        }
        return base.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k] ?? `{${k}}`));
      },
      formatError: (_code: string, _params?: unknown, fb?: { message?: string; hint?: string }) => ({
        message: fb?.message ?? 'Error',
        hint: fb?.hint,
      }),
    }),
  };
});

/** Lightweight ICU plural validator matching Studio's formatIcuMessage rules for test verification. */
function renderSimpleIcu(
  template: string,
  params: Record<string, string | number>,
  locale: 'en' | 'ru',
): { ok: boolean; text: string } {
  const pluralRegex = /\{(\w+),\s*plural,\s*((?:(?:=\d+|one|few|many|other)\s*\{[^{}]*\}\s*)+)\}/g;
  const rules = new Intl.PluralRules(locale);
  let valid = true;
  const withPlurals = template.replace(pluralRegex, (_full, argName: string, body: string) => {
    const rawVal = params[argName];
    const num = typeof rawVal === 'number' ? rawVal : Number(rawVal ?? 0);
    const forms = new Map<string, string>();
    const branchRegex = /(=\d+|one|few|many|other)\s*\{([^{}]*)\}/g;
    let m: RegExpExecArray | null = branchRegex.exec(body);
    while (m) {
      forms.set(m[1]!, m[2]!);
      m = branchRegex.exec(body);
    }
    if (locale === 'ru' && (!forms.has('one') || !forms.has('few') || !forms.has('many') || !forms.has('other'))) {
      valid = false;
    }
    const exact = forms.get(`=${num}`);
    const category = rules.select(num);
    const chosen = exact ?? forms.get(category) ?? forms.get('other');
    if (chosen === undefined) {
      valid = false;
      return '';
    }
    return chosen.replace(/#/g, String(num));
  });
  const text = withPlurals.replace(/\{(\w+)\}/g, (_f, key: string) => String(params[key] ?? `{${key}}`));
  return { ok: valid && !text.includes('plural,'), text };
}

import { subscribe } from '../panels/Attention.js';
import {
  buildOverviewMetricItems,
  computeProjectSettingsPatch,
  computeUserSettingsPatch,
  formatRunIdentifier,
  normalizeSettingsWireDocument,
  resolveDefaultProposalOption,
  resolveQaRestEndpoint,
  resolveVerdictPresentation,
  resolveVerificationPresentation,
  sortModulesByPriority,
  stripRedundantTargetPrefix,
} from '../utils/qa-presentation.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const localesDir = resolve(currentDir, '../../../locales');

function readLocale(locale: 'en' | 'ru'): PluginI18nDictionaryV1 {
  const raw = readFileSync(resolve(localesDir, `${locale}.json`), 'utf8');
  return JSON.parse(raw) as PluginI18nDictionaryV1;
}

const sampleCounts: QAOverviewCounts = {
  totalCases: 337,
  inReleaseCases: 55,
  verifiedReleaseCases: 36,
  releaseBlockerCases: 19,
  unverifiedAllCases: 193,
  verifiedAllCases: 36,
  outsideReleaseCases: 174,
  releaseDebtCases: 28,
  backlogCases: 104,
  internalCases: 42,
  unclassifiedCases: 0,
  archivedCases: 108,
  totalSteps: 912,
  releaseObligations: 165,
  verifiedObligations: 112,
  unmappedSurfaces: 16,
  quarantinedClaims: 75,
  pendingProposals: 2,
};

describe('QA Studio V2 headless Attention module', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fetchStudioPluginDataMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('publishes null immediately without polling when projectId is null', () => {
    const publish = vi.fn();
    const unsubscribe = subscribe({ projectId: null }, publish);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(null);
    expect(fetchStudioPluginDataMock).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('polls every 20s, publishes localized pendingReviews or failedRuns, and cleans up on unsubscribe', async () => {
    const publish = vi.fn();
    fetchStudioPluginDataMock
      .mockResolvedValueOnce({
        count: 3,
        pendingProposals: 3,
        failedRuns: 1,
        mode: 'pending_and_failures',
      })
      .mockResolvedValueOnce({
        count: 1,
        pendingProposals: 0,
        failedRuns: 2,
        mode: 'pending_and_failures',
      })
      .mockResolvedValueOnce({
        count: 0,
        pendingProposals: 0,
        failedRuns: 0,
        mode: 'pending',
      });

    const unsubscribe = subscribe({ projectId: 'proj_1' }, publish);
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchStudioPluginDataMock).toHaveBeenCalledTimes(1);
    expect(fetchStudioPluginDataMock).toHaveBeenCalledWith(
      'proj_1',
      '/v1/plugins/qa/attention',
      expect.any(AbortSignal),
    );
    expect(publish).toHaveBeenLastCalledWith({
      label: '3 case proposals awaiting review',
      localized: {
        key: 'attention.pendingReviews',
        params: { count: 3 },
        fallback: '3 case proposals awaiting review',
      },
    });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchStudioPluginDataMock).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith({
      label: '2 failed test runs',
      localized: {
        key: 'attention.failedRuns',
        params: { count: 2 },
        fallback: '2 failed test runs',
      },
    });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchStudioPluginDataMock).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenLastCalledWith(null);

    const signal = fetchStudioPluginDataMock.mock.calls[0]?.[2] as AbortSignal;
    expect(signal.aborted).toBe(false);
    unsubscribe();
    expect(signal.aborted).toBe(true);

    await vi.advanceTimersByTimeAsync(40_000);
    expect(fetchStudioPluginDataMock).toHaveBeenCalledTimes(3);
  });

  it('publishes null when attention fetch fails', async () => {
    const publish = vi.fn();
    fetchStudioPluginDataMock.mockRejectedValueOnce(new Error('Network unavailable'));

    const unsubscribe = subscribe({ projectId: 'proj_1' }, publish);
    await vi.advanceTimersByTimeAsync(0);

    expect(publish).toHaveBeenLastCalledWith(null);
    unsubscribe();
  });
});

describe('QA Studio V2 presentation & domain math', () => {
  const identityT = (key: string, params?: Record<string, string | number>, fallback?: string) => {
    const template = fallback ?? key;
    if (!params) {
      return template;
    }
    const res = renderSimpleIcu(template, params, 'en');
    return res.ok ? res.text : template;
  };

  it('never renders green readiness verdict when totalCases === 0', () => {
    const emptyCounts: QAOverviewCounts = {
      ...sampleCounts,
      totalCases: 0,
      inReleaseCases: 0,
      verifiedReleaseCases: 0,
      releaseBlockerCases: 0,
    };

    const emptyVerdict = resolveVerdictPresentation('ready', 'complete', emptyCounts, identityT);
    expect(emptyVerdict.tone).toBe('default');
    expect(emptyVerdict.label).toBe('No product cases configured');

    const readyVerdict = resolveVerdictPresentation(
      'ready',
      'complete',
      { ...sampleCounts, releaseBlockerCases: 0, verifiedReleaseCases: 55 },
      identityT,
    );
    expect(readyVerdict.tone).toBe('success');
    expect(readyVerdict.label).toBe('Ready for release');

    const blockedVerdict = resolveVerdictPresentation('blocked', 'complete', sampleCounts, identityT);
    expect(blockedVerdict.tone).toBe('error');
    expect(blockedVerdict.label).toContain('Not ready for release');
  });

  it('reconciles 100% of catalog cases across release and all scopes', () => {
    expect(
      sampleCounts.inReleaseCases + sampleCounts.outsideReleaseCases + sampleCounts.archivedCases,
    ).toBe(sampleCounts.totalCases);

    const releaseMetrics = buildOverviewMetricItems(sampleCounts, 'release', identityT);
    expect(releaseMetrics).toHaveLength(4);
    expect(releaseMetrics[0]?.value).toBe('36 / 55');
    expect(releaseMetrics[1]?.value).toBe(19);
    expect(releaseMetrics[1]?.tone).toBe('error');
    expect(releaseMetrics[2]?.value).toBe(174);
    expect(releaseMetrics[2]?.hint).toContain('108');
    expect(releaseMetrics[3]?.value).toBe(16);
    expect(releaseMetrics[3]?.tone).toBe('warning');

    const allMetrics = buildOverviewMetricItems(sampleCounts, 'all', identityT);
    expect(allMetrics[0]?.value).toBe('36 / 229');
    expect(allMetrics[1]?.value).toBe(193);
    expect(allMetrics[1]?.tone).toBe('error');
  });

  it('maps no-run to warning "No run" without Marketplace trust terminology collision', () => {
    const noRun = resolveVerificationPresentation('no-run', identityT);
    expect(noRun.variant).toBe('warning');
    expect(noRun.label).toBe('No run');
    expect(noRun.label.toLowerCase()).not.toContain('untrusted');

    expect(resolveVerificationPresentation('verified', identityT).variant).toBe('success');
    expect(resolveVerificationPresentation('failed', identityT).variant).toBe('error');
    expect(resolveVerificationPresentation('uncovered', identityT).variant).toBe('error');
    expect(resolveVerificationPresentation('skipped', identityT).variant).toBe('warning');
    expect(resolveVerificationPresentation('unit-only', identityT).variant).toBe('warning');
    expect(resolveVerificationPresentation('archived', identityT).variant).toBe('default');
  });

  it('sorts modules by blockers first, then unmapped surfaces, then label', () => {
    const modules: QAModuleSummary[] = [
      {
        id: 'clean',
        label: 'Clean',
        totalCases: 5,
        inReleaseCases: 5,
        verifiedReleaseCases: 5,
        blockerCases: 0,
        outsideReleaseCases: 0,
        archivedCases: 0,
        localRequiredSteps: 5,
        localVerifiedSteps: 5,
        securedRequiredSteps: 5,
        securedVerifiedSteps: 5,
        unmappedSurfaces: 0,
      },
      {
        id: 'unmapped',
        label: 'Unmapped',
        totalCases: 4,
        inReleaseCases: 4,
        verifiedReleaseCases: 4,
        blockerCases: 0,
        outsideReleaseCases: 0,
        archivedCases: 0,
        localRequiredSteps: 4,
        localVerifiedSteps: 4,
        securedRequiredSteps: 4,
        securedVerifiedSteps: 4,
        unmappedSurfaces: 3,
      },
      {
        id: 'blocked',
        label: 'Blocked',
        totalCases: 6,
        inReleaseCases: 6,
        verifiedReleaseCases: 2,
        blockerCases: 4,
        outsideReleaseCases: 0,
        archivedCases: 0,
        localRequiredSteps: 6,
        localVerifiedSteps: 2,
        securedRequiredSteps: 6,
        securedVerifiedSteps: 2,
        unmappedSurfaces: 1,
      },
    ];

    const sorted = sortModulesByPriority(modules);
    expect(sorted.map((m) => m.id)).toEqual(['blocked', 'unmapped', 'clean']);
  });

  it('resolves recommended proposal option and project-scoped plugin REST endpoint', () => {
    const proposal = {
      selectedOption: undefined,
      options: [
        { value: 'keep', label: 'Keep', description: 'Keep existing' },
        { value: 'update', label: 'Update', description: 'Accept new', recommended: true },
      ],
    } as Pick<QAProposal, 'selectedOption' | 'options'>;

    expect(resolveDefaultProposalOption(proposal)).toBe('update');
    expect(
      resolveQaRestEndpoint('proj_alpha', '/v1/plugins/qa/proposals/prop_1/decide'),
    ).toBe('/api/v1/projects/proj_alpha/rest/plugins/qa/proposals/prop_1/decide');
    expect(
      resolveQaRestEndpoint(null, '/v1/plugins/qa/proposals/prop_1/decide'),
    ).toBe('/v1/plugins/qa/proposals/prop_1/decide');
  });

  it('preserves structured human/CI run IDs while shortening hex SHAs and stripping duplicate target prefixes', () => {
    expect(formatRunIdentifier('jrn-20261229-secured-02')).toBe('jrn-20261229-secured-02');
    expect(formatRunIdentifier('jrn-20261229-local-01')).toBe('jrn-20261229-local-01');
    expect(formatRunIdentifier('dab4beb90123456789abcdef0123456789abcdef')).toBe('dab4beb9');
    expect(formatRunIdentifier('550e8400-e29b-41d4-a716-446655440000')).toBe('550e8400');

    expect(
      stripRedundantTargetPrefix(
        'S-310 — Split repeat installation over an existing version',
        'S-310',
      ),
    ).toBe('Split repeat installation over an existing version');
    expect(
      stripRedundantTargetPrefix('Split repeat installation over an existing version', 'S-310'),
    ).toBe('Split repeat installation over an existing version');
  });

  it('normalizes Host /api/v1/plugins/settings wire payload and computes minimal dirty patches', () => {
    const doc = normalizeSettingsWireDocument({
      effective: {
        casesPath: 'docs/qa/scenarios',
        defaultScope: 'release',
        attentionMode: 'pending',
      },
      ownLayer: {
        defaultScope: 'release',
      },
      expectedRevision: 'rev_42',
      registrationId: 'reg_7',
    });

    expect(doc.expectedRevision).toBe('rev_42');
    expect(doc.registrationId).toBe('reg_7');
    expect(doc.effectiveValues.casesPath).toBe('docs/qa/scenarios');

    const userPatch = computeUserSettingsPatch(
      { defaultScope: 'release', attentionMode: 'pending' },
      { defaultScope: 'all', attentionMode: 'pending' },
    );
    expect(userPatch).toEqual({ defaultScope: 'all' });

    const projectPatch = computeProjectSettingsPatch(
      {
        casesPath: 'docs/qa/scenarios',
        profiles: {
          'local-linux': { mode: 'local', os: 'linux', topology: 'local', required: true },
        },
        gates: {
          requireCaseForNewSurfaces: true,
          requireFailureProofForNewE2e: true,
          autoAllowTestAdditions: true,
        },
      },
      {
        casesPath: 'docs/qa/cases',
        profiles: {
          'local-linux': { mode: 'local', os: 'linux', topology: 'local', required: true },
        },
        gates: {
          requireCaseForNewSurfaces: false,
          requireFailureProofForNewE2e: true,
          autoAllowTestAdditions: true,
        },
      },
    );
    expect(projectPatch).toEqual({
      casesPath: 'docs/qa/cases',
      gates: {
        requireCaseForNewSurfaces: false,
        requireFailureProofForNewE2e: true,
        autoAllowTestAdditions: true,
      },
    });
  });
});

describe('QA Studio V2 EN/RU localization dictionaries', () => {
  it('maintains 1:1 key parity, all 7 QA_* error codes, and 3-form Russian ICU plurals without slang', () => {
    const en = readLocale('en');
    const ru = readLocale('ru');

    expect(en.schema).toBe('kb.plugin-i18n/1');
    expect(ru.schema).toBe('kb.plugin-i18n/1');

    const enUiKeys = Object.keys(en.ui ?? {}).sort();
    const ruUiKeys = Object.keys(ru.ui ?? {}).sort();
    expect(ruUiKeys).toEqual(enUiKeys);

    const requiredErrorCodes = [
      'QA_GATE_FAILED',
      'QA_EVIDENCE_INCOMPLETE',
      'QA_REVIEW_REQUIRED',
      'QA_PROPOSAL_NOT_FOUND',
      'QA_PROPOSAL_CONFLICT',
      'QA_APPROVAL_STALE',
      'QA_POLICY_INVALID',
    ];
    for (const code of requiredErrorCodes) {
      expect(en.errors?.[code]?.message).toBeTruthy();
      expect(en.errors?.[code]?.hint).toBeTruthy();
      expect(ru.errors?.[code]?.message).toBeTruthy();
      expect(ru.errors?.[code]?.hint).toBeTruthy();
    }

    // Verify canonical RU terminology
    expect(ru.ui?.['tabs.overview']).toBe('Обзор');
    expect(ru.ui?.['tabs.cases']).toBe('Кейсы');
    expect(ru.ui?.['tabs.runs']).toBe('Прогоны');
    expect(ru.ui?.['tabs.review']).toBe('Ревью');
    expect(ru.ui?.['overview.metrics.verified']).toBe('Подтверждено');
    expect(ru.ui?.['overview.metrics.blockers']).toBe('Блокеры релиза');
    expect(ru.ui?.['overview.metrics.outsideRelease']).toBe('Вне релиза');
    expect(ru.ui?.['overview.metrics.unmapped']).toBe('Без кейса');
    expect(ru.ui?.['status.noRun']).toBe('Без прогона');
    expect(ru.ui?.['status.archived']).toBe('В архиве');
    expect(ru.ui?.['runs.tab.failures']).toBe('Сбои и пропуски');
    expect(ru.ui?.['runs.tab.flaky']).toBe('Нестабильные');
    expect(ru.ui?.['review.accept']).toBe('Принять');
    expect(ru.ui?.['review.defer']).toBe('Отложить');

    // Verify zero banned slang/calques in Russian dictionary
    const fullRuText = JSON.stringify(ru).toLowerCase();
    expect(fullRuText).not.toContain('скип');
    expect(fullRuText).not.toContain('флейк');
    expect(fullRuText).not.toContain('пробел');
    expect(fullRuText).not.toContain('недоверен');

    // Verify 3-form Slavic ICU pluralization compiles cleanly for 0, 1, 2, 5, 21
    for (const [key, template] of Object.entries(ru.ui ?? {})) {
      if (template.includes('plural,')) {
        for (const count of [0, 1, 2, 5, 21]) {
          const formatted = renderSimpleIcu(template, { count, total: count }, 'ru');
          expect(formatted.ok, `ICU format failed for ru.ui["${key}"] with count=${count}`).toBe(true);
        }
      }
    }
  });
});

import { OverviewView } from '../views/OverviewView.js';
import { RunsView } from '../views/RunsView.js';
import { ReviewView } from '../views/ReviewView.js';

describe('QA Studio V2 rendered view behavior (Overview, Runs, Review)', () => {
  beforeEach(() => {
    useDataMock.mockReset();
    hasPermissionMock.mockReset();
  });

  // case: S-477.5
  it('renders OverviewView across HTTP 500 error, 0-case neutral empty state, and incomplete catalog diagnostics', () => {
    const errHtml = renderToStaticMarkup(
      <OverviewView
        data={undefined}
        isLoading={false}
        isError={true}
        error={new Error('500 Internal Server Error')}
        scope="release"
        onRetry={() => undefined}
        onNavigateUrl={() => undefined}
      />,
    );
    expect(errHtml).toContain('Could not load QA overview');
    expect(errHtml).toContain('Retry');

    const emptyData: QAOverviewResponse = {
      schema: 'kb.qa-overview/v2',
      generatedAt: '2026-12-29T19:00:00.000Z',
      sourceRevision: '125e049f41ab',
      policyDigest: 'pol_1',
      catalogDigest: 'cat_empty',
      completeness: 'complete',
      verdict: 'empty',
      defaultScope: 'release',
      attentionMode: 'pending',
      failOnSkipped: true,
      profiles: {},
      counts: {
        ...sampleCounts,
        totalCases: 0,
        inReleaseCases: 0,
        verifiedReleaseCases: 0,
        releaseBlockerCases: 0,
        pendingProposals: 0,
      },
      diagnostics: [],
      pendingReviews: [],
      modules: [],
    };
    const emptyHtml = renderToStaticMarkup(
      <OverviewView
        data={emptyData}
        isLoading={false}
        isError={false}
        error={null}
        scope="release"
        onRetry={() => undefined}
        onNavigateUrl={() => undefined}
      />,
    );
    expect(emptyHtml).toContain('No product cases configured');
    expect(emptyHtml).toContain('No product cases found');
    expect(emptyHtml).not.toContain('Ready for release');

    const incompleteHtml = renderToStaticMarkup(
      <OverviewView
        data={{
          ...emptyData,
          completeness: 'incomplete',
          verdict: 'incomplete',
          counts: sampleCounts,
          diagnostics: [{ file: 'docs/qa/scenarios/S-999.md', line: 12, message: 'Malformed step table' }],
        }}
        isLoading={false}
        isError={false}
        error={null}
        scope="release"
        onRetry={() => undefined}
        onNavigateUrl={() => undefined}
      />,
    );
    expect(incompleteHtml).toContain('Catalog index is incomplete');
    expect(incompleteHtml).toContain('docs/qa/scenarios/S-999.md:12');
  });

  // case: S-477.2
  // case: S-477.5
  it('renders RunsView across HTTP 500 error, 0-run empty state, 1-run insufficientHistory note, and >=2-run regression alert without Invalid Date', () => {
    useDataMock.mockReturnValueOnce({
      data: undefined,
      isLoading: false,
      isError: true,
      error: new Error('500 Gateway Timeout'),
      refetch: vi.fn(),
    });
    const errorHtml = renderToStaticMarkup(
      <RunsView selectedRunId="" refreshNonce={0} onNavigateUrl={() => undefined} />,
    );
    expect(errorHtml).toContain('Could not load test runs');
    expect(errorHtml).toContain('Retry');

    const emptyRuns: QARunsResponse = {
      schema: 'kb.qa-runs/v2',
      comparisonState: 'empty',
      comparedAt: null,
      previousComparedAt: null,
      hasRegressions: false,
      recent: [],
      failuresAndSkipped: [],
      flaky: [],
    };
    useDataMock.mockReturnValueOnce({
      data: emptyRuns,
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });
    const emptyRunsHtml = renderToStaticMarkup(
      <RunsView selectedRunId="" refreshNonce={0} onNavigateUrl={() => undefined} />,
    );
    expect(emptyRunsHtml).toContain('No test runs recorded yet');
    expect(emptyRunsHtml).not.toContain('Invalid Date');
    expect(emptyRunsHtml).not.toContain('New failures compared to previous run');

    const singleRun: QARunsResponse = {
      schema: 'kb.qa-runs/v2',
      comparisonState: 'insufficientHistory',
      comparedAt: '2026-12-29T18:00:00.000Z',
      previousComparedAt: null,
      hasRegressions: false,
      recent: [
        {
          runId: 'jrn-20261229-local-01',
          runner: 'kb-journey',
          profileId: 'local-macos',
          mode: 'local',
          commitSha: '125e049f41ab',
          branch: 'main',
          verifiedCount: 14,
          failedCount: 0,
          skippedCount: 0,
          durationMs: 4200,
          finishedAt: '2026-12-29T18:00:00.000Z',
          status: 'passed',
          failures: [],
        },
      ],
      failuresAndSkipped: [],
      flaky: [],
    };
    useDataMock.mockReturnValueOnce({
      data: singleRun,
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });
    const singleRunHtml = renderToStaticMarkup(
      <RunsView selectedRunId="" refreshNonce={0} onNavigateUrl={() => undefined} />,
    );
    expect(singleRunHtml).toContain(
      'Single run recorded — regression comparison activates after a second run.',
    );
    expect(singleRunHtml).toContain('jrn-20261229-local-01');
    expect(singleRunHtml).not.toContain('Invalid Date');

    useDataMock.mockReturnValueOnce({
      data: {
        ...singleRun,
        comparisonState: 'compared',
        previousComparedAt: '2026-12-29T17:00:00.000Z',
        hasRegressions: true,
      },
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });
    const regressionHtml = renderToStaticMarkup(
      <RunsView selectedRunId="" refreshNonce={0} onNavigateUrl={() => undefined} />,
    );
    expect(regressionHtml).toContain('New failures compared to previous run');
  });

  // case: S-477.3
  // case: S-477.5
  it('hides Accept/Defer buttons for viewer/developer (showing Awaiting project administrator decision) and renders them for admin', () => {
    const sampleProposals: QAProposalsResponse = {
      schema: 'kb.qa-proposals/v1',
      pendingCount: 1,
      decidedCount: 0,
      items: [
        {
          id: 'prop_role_1',
          tenantId: 'acme',
          projectId: 'proj_test',
          repositoryId: 'repo_1',
          caseId: 'S-187',
          module: 'Installer & Updates',
          title: 'S-187 — Split repeat installation step',
          reason: 'Separate clean bootstrap from upgrade over existing install.',
          trigger: 'expectation_change',
          proposedDiff: '-| S-187.1 | old |\n+| S-187.1 | new |',
          options: [
            {
              value: 'update_expectation',
              label: 'Accept updated case expectation',
              description: 'Authorize new digest',
              recommended: true,
            },
          ],
          changeDigest: 'chg_123',
          policyDigest: 'pol_123',
          authorPrincipalId: 'token:agent',
          authorPrincipalType: 'pat',
          status: 'pending',
          revision: 1,
          createdAt: '2026-12-29T18:30:00.000Z',
          updatedAt: '2026-12-29T18:30:00.000Z',
        },
      ],
    };

    // Viewer / Developer without `decide` permission
    hasPermissionMock.mockReturnValue(false);
    useDataMock.mockReturnValueOnce({
      data: sampleProposals,
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });
    const restrictedHtml = renderToStaticMarkup(
      <ReviewView selectedProposalId="prop_role_1" refreshNonce={0} onNavigateUrl={() => undefined} />,
    );
    expect(restrictedHtml).toContain('Awaiting project administrator decision');
    expect(restrictedHtml).not.toContain('>Accept<');
    expect(restrictedHtml).not.toContain('>Defer<');

    // Admin with `decide` permission
    hasPermissionMock.mockImplementation((slug: string) => slug === 'decide');
    useDataMock.mockReturnValueOnce({
      data: sampleProposals,
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });
    const adminHtml = renderToStaticMarkup(
      <ReviewView selectedProposalId="prop_role_1" refreshNonce={0} onNavigateUrl={() => undefined} />,
    );
    expect(adminHtml).toContain('>Accept<');
    expect(adminHtml).toContain('>Defer<');
    expect(adminHtml).not.toContain('Awaiting project administrator decision');
  });
});
