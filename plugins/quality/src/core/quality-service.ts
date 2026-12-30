import { createHash } from 'node:crypto';
import {
  CACHE_KEYS,
  CACHE_TTLS,
  QUALITY_SCAN_LIMITS,
  type ArchitectureResponse,
  type HotspotFilterKind,
  type HotspotHistoryPoint,
  type HotspotsResponse,
  type LanguageAnatomyEntry,
  type OverviewMetrics,
  type OverviewResponse,
  type OverviewVerdict,
  type QualityPolicy,
  type QualityWindow,
  type ScanContextMeta,
  type StandardsResponse,
  type ZoneAnatomyEntry,
} from '../contracts/index.js';
import { createInvalidInputError, isQualityWindow } from '../utils/index.js';
import {
  hydrateHotspotEntries,
  scoreHotspotEntries,
  type SlimHotspotEntry,
} from './git-telemetry.js';
import { getTrackBHistory, joinTrackBHistoryOntoTrends, recordTrackBHistory } from './history-store.js';
import {
  buildDebtCeilingSummaries,
  loadQualityPolicy,
  serializeQualityPolicy,
} from './policy-store.js';
import { assembleQualityState, type AssembledQualityState } from './quality-assembler.js';
import type { QualityExecutionEnv } from './runtime-io.js';
import { withSingleflight } from './singleflight.js';

export async function computeWorkspaceCacheStamp(
  env: QualityExecutionEnv,
): Promise<string | null> {
  if (!env.cache) {
    return null;
  }
  const [{ policy }, headRes, statusRes, providerEpoch] = await Promise.all([
    loadQualityPolicy(env),
    env.shell.exec('git', ['rev-parse', 'HEAD'], { cwd: env.cwd, timeout: 5_000 }).catch(() => null),
    env.shell
      .exec('git', ['status', '--porcelain=v1', '-z', '-uall'], {
        cwd: env.cwd,
        timeout: 5_000,
        maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
      })
      .catch(() => null),
    env.cache.get<string>(CACHE_KEYS.PROVIDER_EPOCH).catch(() => null),
  ]);

  if (!statusRes || !statusRes.ok) {
    // Non-Git directory: rely on scanWorkspaceFiles fingerprint inside assembleQualityState
    return null;
  }

  const dirtyPaths: string[] = [];
  const tokens = statusRes.stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) {
      continue;
    }
    const x = entry[0];
    const relPath = entry.slice(3);
    if (relPath) {
      dirtyPaths.push(relPath);
    }
    if (x === 'R' || x === 'C') {
      i += 1;
    }
  }

  if (dirtyPaths.length > 256) {
    return null;
  }

  const inspectPaths = [
    ...new Set([
      ...dirtyPaths,
      ...policy.externalRatchets.map((b) => b.path),
    ]),
  ].sort();

  const hashContent = inspectPaths.length <= 32;
  const pathDigests = await Promise.all(
    inspectPaths.map(async (relPath) => {
      try {
        const st = await env.fs.stat(relPath);
        if (!st.isFile()) {
          return `${relPath}:missing`;
        }
        if (hashContent && st.size <= 256 * 1024) {
          const buf = await env.fs.readFileBuffer(relPath);
          const digest = createHash('sha1').update(buf).digest('hex').slice(0, 12);
          return `${relPath}:${st.size}:${digest}`;
        }
        return `${relPath}:${st.size}:${Math.round(st.mtime * 1000)}`;
      } catch {
        return `${relPath}:absent`;
      }
    }),
  );

  const headSha = headRes?.ok && headRes.stdout.trim() ? headRes.stdout.trim() : 'unborn';
  const hasher = createHash('sha1');
  hasher.update(env.cwd);
  hasher.update('\0');
  hasher.update(headSha);
  hasher.update('\0');
  hasher.update(statusRes.stdout);
  hasher.update('\0');
  hasher.update(pathDigests.join('|'));
  hasher.update('\0');
  hasher.update(providerEpoch ?? '0');
  hasher.update('\0');
  hasher.update(JSON.stringify(env.runtimeSettings));
  hasher.update('\0');
  hasher.update(serializeQualityPolicy(policy));
  return hasher.digest('hex').slice(0, 16);
}

function stampedKey(baseKey: string, stamp: string | null): string {
  return stamp ? `${baseKey}:${stamp}` : baseKey;
}

interface CachedHotspotsManifest {
  meta: ScanContextMeta;
  policy: QualityPolicy;
  zones: Array<{ id: string; label: string }>;
  sampledCheckpoints?: Array<{ timestamp: string; label: string }>;
  chunkCount: number;
  historyChunkCount: number;
  inlineItems?: SlimHotspotEntry[];
  inlineCompactHistories?: Record<string, number[]>;
}

const HOTSPOTS_CHUNK_ITEMS = 500;
const HISTORY_CHUNK_FILES = 1_500;

function buildHotspotsSnapshotFromState(state: AssembledQualityState): {
  scored: SlimHotspotEntry[];
  zones: Array<{ id: string; label: string }>;
  fileHistoriesRecord: Record<string, HotspotHistoryPoint[]>;
} {
  const scored = scoreHotspotEntries(state.scan.files, state.policy, state.telemetry);
  const zoneMap = new Map<string, string>();
  for (const item of scored) {
    zoneMap.set(item.zoneId, item.zoneLabel);
  }
  const zones = [...zoneMap.entries()]
    .map(([id, label]) => ({ id, label }))
    .sort((a, b) => a.label.localeCompare(b.label));

  const fileHistoriesRecord: Record<string, HotspotHistoryPoint[]> = {};
  for (const [p, hist] of state.telemetry.fileHistories.entries()) {
    fileHistoriesRecord[p] = hist;
  }

  return { scored, zones, fileHistoriesRecord };
}

async function persistHotspotsCache(
  env: QualityExecutionEnv,
  window: QualityWindow,
  state: AssembledQualityState,
  stamp: string | null,
  precomputed?: ReturnType<typeof buildHotspotsSnapshotFromState>,
): Promise<{
  meta: ScanContextMeta;
  policy: QualityPolicy;
  zones: Array<{ id: string; label: string }>;
  scored: SlimHotspotEntry[];
  fileHistoriesRecord: Record<string, HotspotHistoryPoint[]>;
  sampledCheckpoints?: Array<{ timestamp: string; label: string }>;
}> {
  const { scored, zones, fileHistoriesRecord } =
    precomputed ?? buildHotspotsSnapshotFromState(state);
  const baseCacheKey = stampedKey(`${CACHE_KEYS.HOTSPOTS}:${window}`, stamp);

  if (env.cache && stamp) {
    const cps = state.telemetry.sampledCheckpoints;
    const compactEntries: Array<[string, number[]]> = [];
    if (cps && cps.length > 0) {
      for (const [filePath, pts] of Object.entries(fileHistoriesRecord)) {
        if (pts.length === cps.length) {
          compactEntries.push([filePath, pts.map((pt) => pt.codeLines)]);
        }
      }
    }

    const historyChunks: Array<Record<string, number[]>> = [];
    if (compactEntries.length > HISTORY_CHUNK_FILES) {
      for (let offset = 0; offset < compactEntries.length; offset += HISTORY_CHUNK_FILES) {
        historyChunks.push(
          Object.fromEntries(compactEntries.slice(offset, offset + HISTORY_CHUNK_FILES)),
        );
      }
    }
    const inlineCompactHistories =
      historyChunks.length === 0 ? Object.fromEntries(compactEntries) : undefined;

    const itemChunks: SlimHotspotEntry[][] = [];
    if (scored.length > HOTSPOTS_CHUNK_ITEMS) {
      for (let offset = 0; offset < scored.length; offset += HOTSPOTS_CHUNK_ITEMS) {
        itemChunks.push(scored.slice(offset, offset + HOTSPOTS_CHUNK_ITEMS));
      }
    }

    const manifest: CachedHotspotsManifest = {
      meta: state.meta,
      policy: state.policy,
      zones,
      ...(cps ? { sampledCheckpoints: cps } : {}),
      chunkCount: itemChunks.length,
      historyChunkCount: historyChunks.length,
      ...(itemChunks.length === 0 ? { inlineItems: scored } : {}),
      ...(inlineCompactHistories ? { inlineCompactHistories } : {}),
    };

    await Promise.all([
      ...itemChunks.map((chunk, idx) =>
        env.cache!
          .set(`${baseCacheKey}:c:${idx}`, chunk, CACHE_TTLS.FAST_MS)
          .catch(() => undefined),
      ),
      ...historyChunks.map((hChunk, idx) =>
        env.cache!
          .set(`${baseCacheKey}:h:${idx}`, hChunk, CACHE_TTLS.FAST_MS)
          .catch(() => undefined),
      ),
      env.cache.set(baseCacheKey, manifest, CACHE_TTLS.FAST_MS).catch(() => undefined),
    ]);
  }

  return {
    meta: state.meta,
    policy: state.policy,
    zones,
    scored,
    fileHistoriesRecord,
    sampledCheckpoints: state.telemetry.sampledCheckpoints,
  };
}

async function loadHotspotsCache(
  env: QualityExecutionEnv,
  window: QualityWindow,
  stamp: string | null,
): Promise<{
  meta: ScanContextMeta;
  policy: QualityPolicy;
  zones: Array<{ id: string; label: string }>;
  scored: SlimHotspotEntry[];
  fileHistoriesRecord: Record<string, HotspotHistoryPoint[]>;
  sampledCheckpoints?: Array<{ timestamp: string; label: string }>;
} | null> {
  if (!env.cache || !stamp) {
    return null;
  }
  const baseCacheKey = stampedKey(`${CACHE_KEYS.HOTSPOTS}:${window}`, stamp);
  const manifest = await env.cache.get<CachedHotspotsManifest>(baseCacheKey).catch(() => null);
  if (!manifest || !manifest.policy || !Array.isArray(manifest.zones)) {
    return null;
  }

  let scored: SlimHotspotEntry[] | null = null;
  if (Array.isArray(manifest.inlineItems)) {
    scored = manifest.inlineItems;
  } else if (manifest.chunkCount > 0) {
    const chunks = await Promise.all(
      Array.from({ length: manifest.chunkCount }, (_, idx) =>
        env.cache!.get<SlimHotspotEntry[]>(`${baseCacheKey}:c:${idx}`).catch(() => null),
      ),
    );
    if (chunks.some((c) => !Array.isArray(c))) {
      return null;
    }
    scored = [];
    for (const chunk of chunks) {
      if (chunk) {
        scored.push(...chunk);
      }
    }
  } else {
    return null;
  }

  let compactHistories: Record<string, number[]> = manifest.inlineCompactHistories ?? {};
  if (manifest.historyChunkCount > 0) {
    const hChunks = await Promise.all(
      Array.from({ length: manifest.historyChunkCount }, (_, idx) =>
        env.cache!.get<Record<string, number[]>>(`${baseCacheKey}:h:${idx}`).catch(() => null),
      ),
    );
    if (hChunks.some((hc) => !hc || typeof hc !== 'object')) {
      return null;
    }
    compactHistories = Object.assign({}, ...hChunks);
  }

  const fileHistoriesRecord: Record<string, HotspotHistoryPoint[]> = {};
  const cps = manifest.sampledCheckpoints;
  if (cps && cps.length > 0) {
    for (const [filePath, nums] of Object.entries(compactHistories)) {
      if (Array.isArray(nums) && nums.length === cps.length) {
        fileHistoriesRecord[filePath] = nums.map((codeLines, idx) => ({
          timestamp: cps[idx]!.timestamp,
          label: cps[idx]!.label,
          codeLines,
        }));
      }
    }
  }

  return {
    meta: manifest.meta,
    policy: manifest.policy,
    zones: manifest.zones,
    scored,
    fileHistoriesRecord,
    sampledCheckpoints: manifest.sampledCheckpoints,
  };
}

async function warmSiblingSurfaceCaches(
  env: QualityExecutionEnv,
  window: QualityWindow,
  state: AssembledQualityState,
  stamp: string | null,
  precomputedHotspots?: ReturnType<typeof buildHotspotsSnapshotFromState>,
): Promise<void> {
  if (!env.cache || !stamp) {
    return;
  }
  const standardsPayload: StandardsResponse = {
    meta: state.meta,
    providers: state.providers,
    standards: state.standards,
  };
  await Promise.all([
    env.cache
      .set(stampedKey(CACHE_KEYS.ARCHITECTURE, stamp), state.architecture, CACHE_TTLS.FAST_MS)
      .catch(() => undefined),
    env.cache
      .set(stampedKey(CACHE_KEYS.STANDARDS, stamp), standardsPayload, CACHE_TTLS.FAST_MS)
      .catch(() => undefined),
    persistHotspotsCache(env, window, state, stamp, precomputedHotspots).catch(() => undefined),
  ]);
}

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
  const stamp = await computeWorkspaceCacheStamp(env);
  const cacheKey = stampedKey(`${CACHE_KEYS.OVERVIEW}:${window}`, stamp);

  if (env.cache && stamp) {
    const cached = await env.cache.get<OverviewResponse>(cacheKey).catch(() => null);
    if (cached) {
      return cached;
    }
  }

  return withSingleflight(
    stamp ? env.cache : undefined,
    `overview:${window}:${stamp ?? 'nostamp'}`,
    cacheKey,
    async () => {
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

    const hotspotsSnap = buildHotspotsSnapshotFromState(state);
    const attentionHotspots = hotspotsSnap.scored.filter(
      (h) => h.budgetStatus !== 'within' || h.maxIndent > policy.budgets.maxNestingWarn,
    );
    const allHotspotsWithinBudget = filesOverBudget === 0;
    const topHotspotsSlim = (
      attentionHotspots.length > 0 ? attentionHotspots : hotspotsSnap.scored
    ).slice(0, 5);
    const topHotspots = hydrateHotspotEntries(topHotspotsSlim, policy, {
      includeHistory: false,
    });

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

    if (stamp) {
      await Promise.all([
        env.cache?.set(cacheKey, overview, CACHE_TTLS.FAST_MS).catch(() => undefined),
        warmSiblingSurfaceCaches(env, window, state, stamp, hotspotsSnap),
      ]);
    }
    return overview;
  });
}

export async function getQualityArchitecture(env: QualityExecutionEnv): Promise<ArchitectureResponse> {
  const stamp = await computeWorkspaceCacheStamp(env);
  const archKey = stampedKey(CACHE_KEYS.ARCHITECTURE, stamp);
  if (env.cache && stamp) {
    const cached = await env.cache.get<ArchitectureResponse>(archKey).catch(() => null);
    if (cached) {
      return cached;
    }
  }
  return withSingleflight(
    stamp ? env.cache : undefined,
    `architecture:${stamp ?? 'nostamp'}`,
    archKey,
    async () => {
      const defaultWin = env.runtimeSettings.defaultWindow;
      const state = await assembleQualityState(env, defaultWin);
      await warmSiblingSurfaceCaches(env, defaultWin, state, stamp);
      return state.architecture;
    },
  );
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

  const stamp = await computeWorkspaceCacheStamp(env);
  const baseCacheKey = stampedKey(`${CACHE_KEYS.HOTSPOTS}:${window}`, stamp);
  let baseSnap = await loadHotspotsCache(env, window, stamp);

  if (!baseSnap) {
    baseSnap = await withSingleflight(
      stamp ? env.cache : undefined,
      `hotspots:${window}:${stamp ?? 'nostamp'}`,
      baseCacheKey,
      async () => {
        const state = await assembleQualityState(env, window);
        const precomputed = buildHotspotsSnapshotFromState(state);
        const built = await persistHotspotsCache(env, window, state, stamp, precomputed);
        if (stamp) {
          await Promise.all([
            env.cache
              ?.set(stampedKey(CACHE_KEYS.ARCHITECTURE, stamp), state.architecture, CACHE_TTLS.FAST_MS)
              .catch(() => undefined),
            env.cache
              ?.set(
                stampedKey(CACHE_KEYS.STANDARDS, stamp),
                {
                  meta: state.meta,
                  providers: state.providers,
                  standards: state.standards,
                } satisfies StandardsResponse,
                CACHE_TTLS.FAST_MS,
              )
              .catch(() => undefined),
          ]);
        }
        return built;
      },
    );
  }

  const { meta, policy, zones, scored: allItems, fileHistoriesRecord, sampledCheckpoints } = baseSnap;
  const maxNestingWarn = policy.budgets.maxNestingWarn;

  let filtered = allItems;
  if (filter === 'over-budget') {
    filtered = filtered.filter((item) => item.budgetStatus !== 'within');
  } else if (filter === 'overheating') {
    filtered = filtered.filter(
      (item) =>
        item.pressureScore >= 35 ||
        item.budgetStatus !== 'within' ||
        item.maxIndent >= maxNestingWarn,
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
  const hydratedItems = hydrateHotspotEntries(filtered.slice(0, limit), policy, {
    fileHistories: fileHistoriesRecord,
    sampledCheckpoints,
    includeHistory: true,
  });

  return {
    meta,
    zones,
    items: hydratedItems,
    totalCount,
  };
}

export async function getQualityStandards(env: QualityExecutionEnv): Promise<StandardsResponse> {
  const stamp = await computeWorkspaceCacheStamp(env);
  const stdKey = stampedKey(CACHE_KEYS.STANDARDS, stamp);
  if (env.cache && stamp) {
    const cached = await env.cache.get<StandardsResponse>(stdKey).catch(() => null);
    if (cached) {
      return cached;
    }
  }
  return withSingleflight(
    stamp ? env.cache : undefined,
    `standards:${stamp ?? 'nostamp'}`,
    stdKey,
    async () => {
      const defaultWin = env.runtimeSettings.defaultWindow;
      const state = await assembleQualityState(env, defaultWin);
      const response: StandardsResponse = {
        meta: state.meta,
        providers: state.providers,
        standards: state.standards,
      };
      await warmSiblingSurfaceCaches(env, defaultWin, state, stamp);
      return response;
    },
  );
}
