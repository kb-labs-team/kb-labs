import {
  CACHE_KEYS,
  CACHE_TTLS,
  type ArchitectureResponse,
  type HotspotFilterKind,
  type HotspotsResponse,
  type LanguageAnatomyEntry,
  type OverviewMetrics,
  type OverviewResponse,
  type OverviewVerdict,
  type QualityWindow,
  type ScanContextMeta,
  type StandardsResponse,
  type ZoneAnatomyEntry,
} from '../contracts/index.js';
import { createInvalidInputError, isQualityWindow } from '../utils/index.js';
import { buildHotspotEntries, collectGitTelemetry } from './git-telemetry.js';
import { getTrackBHistory, joinTrackBHistoryOntoTrends, recordTrackBHistory } from './history-store.js';
import {
  buildDebtCeilingSummaries,
  checkIsPolicyDirty,
  detectWorkspaceWritable,
  loadQualityPolicy,
} from './policy-store.js';
import { assembleQualityState } from './quality-assembler.js';
import type { QualityExecutionEnv } from './runtime-io.js';
import { scanWorkspaceFiles } from './scanner.js';
import { withSingleflight } from './singleflight.js';

export function resolveEffectiveWindow(
  env: QualityExecutionEnv,
  rawWindow?: string,
): QualityWindow {
  if (rawWindow === undefined || rawWindow === '') {
    return env.runtimeSettings.defaultWindow;
  }
  if (!isQualityWindow(rawWindow)) {
    throw createInvalidInputError(
      `Invalid window "${rawWindow}". Expected one of: 7d, 30d, 90d.`,
      'Pass --window 7d, --window 30d, or --window 90d.',
    );
  }
  return rawWindow;
}

export async function getQualityOverview(
  env: QualityExecutionEnv,
  rawWindow?: string,
): Promise<OverviewResponse> {
  const window = resolveEffectiveWindow(env, rawWindow);
  const cacheKey = `${CACHE_KEYS.OVERVIEW}:${window}`;

  if (env.cache) {
    const cached = await env.cache.get<OverviewResponse>(cacheKey).catch(() => null);
    if (cached) {
      return cached;
    }
  }

  return withSingleflight(env.cache, `overview:${window}`, cacheKey, async () => {
    const state = await assembleQualityState(env, window);
    const { scan, policy, telemetry, standards, providers, meta } = state;

    let prodLines = 0;
    let testLines = 0;
    let docsLines = 0;
    let configLines = 0;
    let prodFiles = 0;
    let testFiles = 0;
    let filesOverBudgetWarn = 0;
    let filesOverBudgetError = 0;

    const zoneAgg = new Map<
      string,
      { id: string; label: string; prodLines: number; testLines: number; packages: Set<string> }
    >();
    const langAgg = new Map<
      string,
      { language: string; prodLines: number; testLines: number; otherLines: number; fileCount: number }
    >();

    for (const file of scan.files) {
      let langEntry = langAgg.get(file.language);
      if (!langEntry) {
        langEntry = { language: file.language, prodLines: 0, testLines: 0, otherLines: 0, fileCount: 0 };
        langAgg.set(file.language, langEntry);
      }
      langEntry.fileCount += 1;

      if (file.role === 'prod') {
        prodFiles += 1;
        prodLines += file.codeLines;
        langEntry.prodLines += file.codeLines;
        if (file.codeLines >= policy.budgets.prodFileLines.error) {
          filesOverBudgetError += 1;
        } else if (file.codeLines >= policy.budgets.prodFileLines.warn) {
          filesOverBudgetWarn += 1;
        }
      } else if (file.role === 'test') {
        testFiles += 1;
        testLines += file.codeLines;
        langEntry.testLines += file.codeLines;
        if (file.codeLines >= policy.budgets.testFileLines.error) {
          filesOverBudgetError += 1;
        } else if (file.codeLines >= policy.budgets.testFileLines.warn) {
          filesOverBudgetWarn += 1;
        }
      } else if (file.role === 'docs') {
        docsLines += file.codeLines;
        langEntry.otherLines += file.codeLines;
      } else if (file.role === 'config') {
        configLines += file.codeLines;
        langEntry.otherLines += file.codeLines;
      }

      if (file.role === 'prod' || file.role === 'test') {
        let zEntry = zoneAgg.get(file.zoneId);
        if (!zEntry) {
          zEntry = { id: file.zoneId, label: file.zoneLabel, prodLines: 0, testLines: 0, packages: new Set() };
          zoneAgg.set(file.zoneId, zEntry);
        }
        if (file.role === 'prod') {
          zEntry.prodLines += file.codeLines;
        } else {
          zEntry.testLines += file.codeLines;
        }
        if (file.packageName) {
          zEntry.packages.add(file.packageName);
        }
      }
    }

    const filesOverBudget = filesOverBudgetWarn + filesOverBudgetError;
    const testToProdRatio = prodLines > 0 ? Math.round((testLines / prodLines) * 100) / 100 : 0;

    const ceilings = buildDebtCeilingSummaries(standards);
    const activeCeilingsCount = ceilings.length;
    const debtRemaining = ceilings.reduce((acc, c) => acc + c.currentCount, 0);
    const debtInitialTotal = ceilings.reduce((acc, c) => acc + c.initialCount, 0);
    const debtBurnedPercent =
      activeCeilingsCount > 0 && debtInitialTotal > 0
        ? Math.max(0, Math.min(100, Math.round(((debtInitialTotal - debtRemaining) / debtInitialTotal) * 100)))
        : null;

    const evaluatedStandards = standards.filter(
      (s) => s.status === 'met' || s.status === 'under-ceiling' || s.status === 'breached',
    );
    const standardsMet = evaluatedStandards.filter((s) => s.status === 'met').length;
    const standardsUnderCeiling = evaluatedStandards.filter((s) => s.status === 'under-ceiling').length;
    const standardsBreached = evaluatedStandards.filter((s) => s.status === 'breached').length;
    const hasProviderError = providers.some((p) => p.status === 'error');
    const unavailableProviders = providers.filter(
      (p) =>
        (p.id === 'devkit' || p.id === 'knip' || p.id === 'external-ratchet') &&
        (p.status === 'unavailable' || p.status === 'error'),
    ).length;

    let tone: OverviewVerdict['tone'] = 'healthy';
    if (standardsBreached > 0) {
      tone = 'error';
    } else if (hasProviderError || standardsUnderCeiling > 0 || filesOverBudgetWarn > 0) {
      tone = 'warning';
    }

    const verdict: OverviewVerdict = {
      tone,
      activeStandardsTotal: evaluatedStandards.length,
      standardsMet,
      standardsBreached,
      standardsUnderCeiling,
      unavailableProviders,
    };

    const violationsTotal = evaluatedStandards.reduce((acc, s) => acc + s.currentCount, 0);

    if (meta.isGitRepo && meta.headSha && meta.branch) {
      await recordTrackBHistory(env.documentDatabase, {
        branch: meta.branch,
        commitSha: meta.headSha,
        timestamp: meta.scannedAt,
        prodLines,
        testLines,
        filesOverBudget,
        debtRemaining,
        violationsTotal,
        standardsBreached,
      });
    }

    const historyResponse = await getTrackBHistory(env.documentDatabase, {
      branch: meta.branch,
      limit: 200,
    });

    const trends = joinTrackBHistoryOntoTrends(telemetry.trends, historyResponse.entries, {
      commitSha: meta.headSha,
      debtRemaining,
      violationsTotal,
    });

    const anatomyByZone: ZoneAnatomyEntry[] = [...zoneAgg.values()]
      .map((z) => ({
        id: z.id,
        label: z.label,
        prodLines: z.prodLines,
        testLines: z.testLines,
        packageCount: z.packages.size,
        deltaLines: meta.isGitRepo && meta.headSha ? (telemetry.deltas.zoneDeltas.get(z.id) ?? 0) : null,
      }))
      .sort((a, b) => b.prodLines + b.testLines - (a.prodLines + a.testLines) || a.id.localeCompare(b.id));

    const anatomyByLanguage: LanguageAnatomyEntry[] = [...langAgg.values()]
      .map((l) => ({
        language: l.language,
        prodLines: l.prodLines,
        testLines: l.testLines,
        otherLines: l.otherLines,
        fileCount: l.fileCount,
        deltaLines: meta.isGitRepo && meta.headSha ? (telemetry.deltas.languageDeltas.get(l.language) ?? 0) : null,
      }))
      .sort(
        (a, b) =>
          b.prodLines + b.testLines + b.otherLines - (a.prodLines + a.testLines + a.otherLines) ||
          a.language.localeCompare(b.language),
      );

    const allHotspots = buildHotspotEntries(scan.files, policy, telemetry);
    const attentionHotspots = allHotspots.filter(
      (h) => h.budgetStatus !== 'within' || h.maxIndent > policy.budgets.maxNestingWarn,
    );
    const allHotspotsWithinBudget = filesOverBudget === 0;
    const topHotspots = (attentionHotspots.length > 0 ? attentionHotspots : allHotspots).slice(0, 5);

    const metrics: OverviewMetrics = {
      prodLines,
      prodLinesDelta: telemetry.deltas.prodLinesDelta,
      testLines,
      testLinesDelta: telemetry.deltas.testLinesDelta,
      docsLines,
      configLines,
      totalFiles: scan.files.length,
      prodFiles,
      testFiles,
      testToProdRatio,
      testToProdRatioDelta: telemetry.deltas.testToProdRatioDelta,
      filesOverBudget,
      filesOverBudgetWarn,
      filesOverBudgetError,
      filesOverBudgetDelta: telemetry.deltas.filesOverBudgetDelta,
      debtRemaining,
      debtInitialTotal,
      debtBurnedPercent,
      activeCeilingsCount,
    };

    const overview: OverviewResponse = {
      meta,
      providers,
      verdict,
      metrics,
      trends,
      anatomyByZone,
      anatomyByLanguage,
      topHotspots,
      allHotspotsWithinBudget,
      totalAttentionHotspots: attentionHotspots.length,
      topCeilings: ceilings.slice(0, 5),
    };

    await env.cache?.set(cacheKey, overview, CACHE_TTLS.FAST_MS).catch(() => undefined);
    return overview;
  });
}

export async function getQualityArchitecture(env: QualityExecutionEnv): Promise<ArchitectureResponse> {
  if (env.cache) {
    const cached = await env.cache.get<ArchitectureResponse>(CACHE_KEYS.ARCHITECTURE).catch(() => null);
    if (cached) {
      return cached;
    }
  }
  return withSingleflight(env.cache, 'architecture', CACHE_KEYS.ARCHITECTURE, async () => {
    const state = await assembleQualityState(env, env.runtimeSettings.defaultWindow);
    await env.cache?.set(CACHE_KEYS.ARCHITECTURE, state.architecture, CACHE_TTLS.FAST_MS).catch(() => undefined);
    return state.architecture;
  });
}

export interface HotspotsQueryOptions {
  window?: string;
  filter?: string;
  zone?: string;
  search?: string;
  limit?: number;
}

export async function getQualityHotspots(
  env: QualityExecutionEnv,
  query?: HotspotsQueryOptions,
): Promise<HotspotsResponse> {
  const window = resolveEffectiveWindow(env, query?.window);
  const filter: HotspotFilterKind =
    query?.filter === 'overheating' || query?.filter === 'over-budget' || query?.filter === 'fastest-growing'
      ? query.filter
      : 'all';

  const { policy } = await loadQualityPolicy(env);
  const scan = await scanWorkspaceFiles(env, policy);
  const [telemetry, isPolicyDirty, isWorkspaceWritable] = await Promise.all([
    collectGitTelemetry(env, scan.isGitRepo, scan.files, policy, window),
    checkIsPolicyDirty(env, scan.isGitRepo),
    detectWorkspaceWritable(env),
  ]);

  const meta: ScanContextMeta = {
    scannedAt: new Date().toISOString(),
    isGitRepo: scan.isGitRepo,
    isShallowRepo: telemetry.isShallowRepo,
    ...(telemetry.headSha ? { headSha: telemetry.headSha } : {}),
    ...(telemetry.branch ? { branch: telemetry.branch } : {}),
    window,
    availableCommitsInWindow: telemetry.availableCommitsInWindow,
    isPolicyDirty,
    isWorkspaceWritable,
    skippedProtectedFiles: scan.skippedProtectedFiles,
    ...(scan.truncatedFileScan ? { truncatedFileScan: true } : {}),
  };

  const allItems = buildHotspotEntries(scan.files, policy, telemetry);
  const zoneMap = new Map<string, string>();
  for (const item of allItems) {
    zoneMap.set(item.zoneId, item.zoneLabel);
  }
  const zones = [...zoneMap.entries()]
    .map(([id, label]) => ({ id, label }))
    .sort((a, b) => a.label.localeCompare(b.label));

  let filtered = allItems;
  if (filter === 'over-budget') {
    filtered = filtered.filter((item) => item.budgetStatus !== 'within');
  } else if (filter === 'overheating') {
    filtered = filtered.filter(
      (item) =>
        item.pressureScore >= 35 ||
        item.budgetStatus !== 'within' ||
        item.maxIndent >= policy.budgets.maxNestingWarn,
    );
  } else if (filter === 'fastest-growing') {
    filtered = [...filtered]
      .filter((item) => item.netDelta > 0)
      .sort((a, b) => b.netDelta - a.netDelta || b.pressureScore - a.pressureScore);
  }

  if (query?.zone && query.zone.trim()) {
    const targetZone = query.zone.trim();
    filtered = filtered.filter((item) => item.zoneId === targetZone);
  }

  if (query?.search && query.search.trim()) {
    const needle = query.search.trim().toLowerCase();
    filtered = filtered.filter(
      (item) =>
        item.path.toLowerCase().includes(needle) ||
        (item.packageName?.toLowerCase().includes(needle) ?? false) ||
        item.zoneLabel.toLowerCase().includes(needle),
    );
  }

  const totalCount = filtered.length;
  const limit = query?.limit && query.limit > 0 ? Math.min(500, query.limit) : 200;

  return {
    meta,
    zones,
    items: filtered.slice(0, limit),
    totalCount,
  };
}

export async function getQualityStandards(env: QualityExecutionEnv): Promise<StandardsResponse> {
  if (env.cache) {
    const cached = await env.cache.get<StandardsResponse>(CACHE_KEYS.STANDARDS).catch(() => null);
    if (cached) {
      return cached;
    }
  }
  return withSingleflight(env.cache, 'standards', CACHE_KEYS.STANDARDS, async () => {
    const state = await assembleQualityState(env, env.runtimeSettings.defaultWindow);
    const response: StandardsResponse = {
      meta: state.meta,
      providers: state.providers,
      standards: state.standards,
    };
    await env.cache?.set(CACHE_KEYS.STANDARDS, response, CACHE_TTLS.FAST_MS).catch(() => undefined);
    return response;
  });
}
