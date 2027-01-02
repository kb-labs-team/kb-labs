/**
 * Extensible usage limits & quota contract (`S-492.14`).
 *
 * Separates observable advisory vendor limits (e.g. `agy usage`) from future
 * enforced SaaS quotas (`tenant` / `project` / `user`).
 *
 * Security invariants:
 *  - `GET /limits` MUST spawn zero subprocesses (reads cache / future platform providers only).
 *  - `POST /backends/:id/limits/refresh` checks runner policy & human operator BEFORE
 *    consulting single-flight maps or cache.
 *  - Raw stdout/stderr never leak into HTTP responses or logs.
 */

import { findExecutableOnPath } from './base-cli-runner.js';
import { computeRunnerPolicyRevision, resolveRunnerAccess } from './policy.js';
import { runBoundedCliProbe } from './probe.js';
import { getCliBackendEntry, type AgentBackendId, type AgentsBackendsConfig } from './types.js';

export type LimitScope = 'runner' | 'tenant' | 'project' | 'user';

export type QuotaMetric =
  | 'requests'
  | 'tokens'
  | 'cost'
  | 'concurrency'
  | 'provider-capacity';

export type QuotaBalance =
  | {
      readonly kind: 'absolute';
      readonly limit: number;
      readonly remaining: number;
      readonly currency?: string;
    }
  | {
      readonly kind: 'percentage';
      readonly remainingPercent: number;
    };

export interface QuotaWindow {
  readonly id: string;
  readonly metric: QuotaMetric;
  readonly period: 'rolling' | 'fixed' | 'instant' | 'unknown';
  readonly durationSeconds?: number;
  readonly resetAt?: string;
  readonly balance: QuotaBalance;
}

export interface UsageLimitSnapshot {
  readonly schemaVersion: 1;
  readonly source: string;
  readonly scope: LimitScope;
  readonly enforcement: 'advisory' | 'enforced';
  readonly backendId?: AgentBackendId;
  readonly modelGroup?: string;
  readonly status: 'ok' | 'partial' | 'unavailable' | 'unsupported';
  readonly observedAt?: string;
  readonly stale: boolean;
  readonly windows: readonly QuotaWindow[];
  readonly code?: string;
}

export interface EffectiveLimitBottleneck {
  readonly source: string;
  readonly scope: LimitScope;
  readonly windowId: string;
  readonly modelGroup?: string;
  readonly remainingPercent: number | null;
  readonly resetAt?: string;
}

export interface AgentLimitsResponse {
  readonly schemaVersion: 1;
  readonly snapshots: readonly UsageLimitSnapshot[];
  readonly effective: {
    readonly state: 'available' | 'exhausted' | 'unknown';
    readonly bottlenecks: readonly EffectiveLimitBottleneck[];
    readonly retryAt?: string;
  };
}

export interface LimitsCacheStore {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttl?: number): Promise<void>;
  delete?(key: string): Promise<void>;
}

export interface LimitsContext {
  readonly securedMode: boolean;
  readonly config?: AgentsBackendsConfig;
  readonly backendId?: AgentBackendId;
  readonly modelId?: string;
  readonly scopeKey: string;
  readonly cache?: LimitsCacheStore;
}

export interface UsageLimitsProvider {
  readonly id: string;
  getCachedSnapshots(context: LimitsContext): readonly UsageLimitSnapshot[];
  getCachedSnapshotsAsync?(context: LimitsContext): Promise<readonly UsageLimitSnapshot[]>;
  refreshSnapshots?(context: LimitsContext, backendId: AgentBackendId): Promise<readonly UsageLimitSnapshot[]>;
}

export const LIMITS_PROBE_TIMEOUT_MS = 20_000;
export const LIMITS_CACHE_TTL_MS = 2 * 60_000;
export const LIMITS_STALE_MAX_MS = 15 * 60_000;
export const LIMITS_NEGATIVE_TTL_MS = 15_000;

interface CachedEntry {
  snapshots: readonly UsageLimitSnapshot[];
  observedAtMs: number;
  expiresAtMs: number;
  staleUntilMs: number;
  negative: boolean;
}

const limitsCache = new Map<string, CachedEntry>();
const inflightRefreshes = new Map<string, Promise<readonly UsageLimitSnapshot[]>>();

export function clearLimitsCacheForTests(): void {
  limitsCache.clear();
  inflightRefreshes.clear();
}

function normalizeModelGroup(rawGroup: string): string {
  const lower = rawGroup.trim().toLowerCase();
  if (lower.includes('gemini')) { return 'gemini'; }
  if (lower.includes('claude') || lower.includes('gpt')) { return 'claude-gpt'; }
  return lower.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'default';
}

function normalizeWindowInfo(rawWindow: string): { id: string; durationSeconds?: number } {
  const lower = rawWindow.trim().toLowerCase();
  if (lower.includes('five hour') || lower.includes('5h') || lower.includes('5-hour')) {
    return { id: 'five-hour', durationSeconds: 5 * 3600 };
  }
  if (lower.includes('weekly') || lower.includes('week')) {
    return { id: 'weekly', durationSeconds: 7 * 24 * 3600 };
  }
  if (lower.includes('daily') || lower.includes('day')) {
    return { id: 'daily', durationSeconds: 24 * 3600 };
  }
  if (lower.includes('monthly') || lower.includes('month')) {
    return { id: 'monthly' };
  }
  const slug = lower.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'quota';
  return { id: slug };
}

function isValidIsoTimestamp(value: string): boolean {
  if (!value || !/^\d{4}-\d{2}-\d{2}T/.test(value)) { return false; }
  const ms = Date.parse(value);
  return Number.isFinite(ms);
}

/**
 * Strict TSV parser for `agy usage` output (`S-492.14`).
 * Never calls `.trim()` on the whole line before splitting by `\t`, so an empty
 * trailing 4th column (missing reset timestamp) is preserved accurately.
 */
export function parseAgyUsageOutput(stdout: string, observedAt = new Date().toISOString()): UsageLimitSnapshot[] {
  const cleanedLines = stdout
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .split(/\r?\n/);

  const groups = new Map<string, { windows: Map<string, QuotaWindow> }>();
  let invalidLines = 0;
  let validLines = 0;

  for (const rawLine of cleanedLines) {
    // Strip leading spinner CR segment without stripping trailing tabs.
    const crIdx = rawLine.lastIndexOf('\r');
    const line = crIdx >= 0 ? rawLine.slice(crIdx + 1) : rawLine;
    if (!line.trim()) { continue; }
    const cols = line.split('\t');
    if (cols.length < 3) {
      invalidLines++;
      continue;
    }
    const rawGroup = cols[0]!.trim();
    const rawWindow = cols[1]!.trim();
    const rawPercent = cols[2]!.trim();
    const rawReset = (cols[3] ?? '').trim();

    if (!rawGroup || !rawWindow) {
      invalidLines++;
      continue;
    }
    const pctMatch = /^(\d{1,3}(?:\.\d+)?)%$/.exec(rawPercent);
    if (!pctMatch) {
      invalidLines++;
      continue;
    }
    const pct = Number(pctMatch[1]);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      invalidLines++;
      continue;
    }
    if (rawReset && !isValidIsoTimestamp(rawReset)) {
      invalidLines++;
      continue;
    }

    const modelGroup = normalizeModelGroup(rawGroup);
    const { id: windowId, durationSeconds } = normalizeWindowInfo(rawWindow);
    let bucket = groups.get(modelGroup);
    if (!bucket) {
      bucket = { windows: new Map() };
      groups.set(modelGroup, bucket);
    }
    if (!bucket.windows.has(windowId)) {
      bucket.windows.set(windowId, {
        id: windowId,
        metric: 'provider-capacity',
        period: 'unknown',
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        ...(rawReset ? { resetAt: rawReset } : {}),
        balance: {
          kind: 'percentage',
          remainingPercent: pct,
        },
      });
    }
    validLines++;
  }

  if (validLines === 0) {
    return [{
      schemaVersion: 1,
      source: 'agy',
      scope: 'runner',
      enforcement: 'advisory',
      backendId: 'agy',
      status: 'unavailable',
      observedAt,
      stale: false,
      windows: [],
      code: invalidLines > 0 ? 'limits_parse_failed' : 'limits_empty',
    }];
  }

  const status: UsageLimitSnapshot['status'] = invalidLines > 0 ? 'partial' : 'ok';
  return Array.from(groups.entries()).map(([modelGroup, bucket]) => ({
    schemaVersion: 1 as const,
    source: 'agy',
    scope: 'runner' as const,
    enforcement: 'advisory' as const,
    backendId: 'agy' as const,
    modelGroup,
    status,
    observedAt,
    stale: false,
    windows: Array.from(bucket.windows.values()),
  }));
}

export function matchAgyModelGroup(modelId: string | undefined): string | undefined {
  if (!modelId) { return undefined; }
  const lower = modelId.trim().toLowerCase();
  if (lower.startsWith('gemini')) { return 'gemini'; }
  if (lower.startsWith('claude') || lower.startsWith('gpt')) { return 'claude-gpt'; }
  return undefined;
}

function windowRemainingPercent(window: QuotaWindow): number | null {
  if (window.balance.kind === 'percentage') {
    return window.balance.remainingPercent;
  }
  if (window.balance.limit <= 0) {
    return null;
  }
  const pct = (window.balance.remaining / window.balance.limit) * 100;
  return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
}

export function computeEffectiveLimits(
  snapshots: readonly UsageLimitSnapshot[],
  options: { backendId?: AgentBackendId; modelId?: string },
): AgentLimitsResponse['effective'] {
  const targetBackend = options.backendId;
  const targetGroup = targetBackend === 'agy' ? matchAgyModelGroup(options.modelId) : undefined;

  const applicable = snapshots.filter((snap) => {
    if (snap.stale || (snap.status !== 'ok' && snap.status !== 'partial')) {
      return false;
    }
    if (snap.scope === 'runner' && targetBackend && snap.backendId && snap.backendId !== targetBackend) {
      return false;
    }
    if (snap.modelGroup && targetBackend === 'agy') {
      if (targetGroup && snap.modelGroup !== targetGroup) {
        return false;
      }
      // If no specific model selected, prefer unknown rather than pooling distinct AGY model groups.
      if (!targetGroup && snapshots.some((s) => s.backendId === 'agy' && s.modelGroup)) {
        return false;
      }
    }
    if (!targetBackend && snap.scope === 'runner') {
      return false;
    }
    return true;
  });

  interface EvaluatedWindow {
    snap: UsageLimitSnapshot;
    window: QuotaWindow;
    remainingPercent: number | null;
  }

  const evaluated: EvaluatedWindow[] = [];
  for (const snap of applicable) {
    for (const window of snap.windows) {
      evaluated.push({ snap, window, remainingPercent: windowRemainingPercent(window) });
    }
  }

  if (evaluated.length === 0) {
    return { state: 'unknown', bottlenecks: [] };
  }

  const exhausted = evaluated.filter((item) => item.remainingPercent !== null && item.remainingPercent <= 0);
  if (exhausted.length > 0) {
    const allResetsKnown = exhausted.every((item) => typeof item.window.resetAt === 'string' && isValidIsoTimestamp(item.window.resetAt));
    let retryAt: string | undefined;
    if (allResetsKnown) {
      const latestMs = Math.max(...exhausted.map((item) => Date.parse(item.window.resetAt!)));
      retryAt = new Date(latestMs).toISOString();
    }
    return {
      state: 'exhausted',
      bottlenecks: exhausted.map((item) => ({
        source: item.snap.source,
        scope: item.snap.scope,
        windowId: item.window.id,
        ...(item.snap.modelGroup ? { modelGroup: item.snap.modelGroup } : {}),
        remainingPercent: 0,
        ...(item.window.resetAt ? { resetAt: item.window.resetAt } : {}),
      })),
      ...(retryAt ? { retryAt } : {}),
    };
  }

  const numeric = evaluated.filter((item) => item.remainingPercent !== null);
  if (numeric.length === 0) {
    return { state: 'unknown', bottlenecks: [] };
  }
  const minRemaining = Math.min(...numeric.map((item) => item.remainingPercent!));
  const tightest = numeric.filter((item) => item.remainingPercent === minRemaining);
  return {
    state: 'available',
    bottlenecks: tightest.map((item) => ({
      source: item.snap.source,
      scope: item.snap.scope,
      windowId: item.window.id,
      ...(item.snap.modelGroup ? { modelGroup: item.snap.modelGroup } : {}),
      remainingPercent: item.remainingPercent,
      ...(item.window.resetAt ? { resetAt: item.window.resetAt } : {}),
    })),
  };
}

function buildCacheKey(backendId: AgentBackendId, executable: string, scopeKey: string, policyRevision: number): string {
  return `agent:limits:${backendId}:${executable}:${scopeKey}:${policyRevision}`;
}

function unsupportedSnapshot(backendId: AgentBackendId): UsageLimitSnapshot {
  return {
    schemaVersion: 1,
    source: backendId,
    scope: 'runner',
    enforcement: 'advisory',
    backendId,
    status: 'unsupported',
    stale: false,
    windows: [],
    code: 'limits_unsupported',
  };
}

function resolveCachedEntry(entry: CachedEntry | null | undefined, now = Date.now()): readonly UsageLimitSnapshot[] | null {
  if (!entry || !Array.isArray(entry.snapshots)) { return null; }
  if (now >= entry.staleUntilMs) {
    return null;
  }
  const isStale = now >= entry.expiresAtMs;
  if (!isStale) {
    return entry.snapshots;
  }
  return entry.snapshots.map((snap) => ({ ...snap, stale: true }));
}

function getCachedEntry(key: string, now = Date.now()): readonly UsageLimitSnapshot[] | null {
  const entry = limitsCache.get(key);
  if (!entry) { return null; }
  const resolved = resolveCachedEntry(entry, now);
  if (!resolved) {
    limitsCache.delete(key);
    return null;
  }
  return resolved;
}

async function readSharedCacheEntry(cache: LimitsCacheStore | undefined, key: string): Promise<CachedEntry | null> {
  if (!cache) { return null; }
  try {
    return await cache.get<CachedEntry>(key);
  } catch {
    return null;
  }
}

async function writeSharedCacheEntry(cache: LimitsCacheStore | undefined, key: string, entry: CachedEntry, ttlMs: number): Promise<void> {
  if (!cache) { return; }
  try {
    await cache.set(key, entry, ttlMs);
  } catch {
    // Non-fatal: L1 in-memory cache still holds the entry.
  }
}

function notCheckedSnapshot(): UsageLimitSnapshot {
  return {
    schemaVersion: 1,
    source: 'agy',
    scope: 'runner',
    enforcement: 'advisory',
    backendId: 'agy',
    status: 'unavailable',
    stale: false,
    windows: [],
    code: 'limits_not_checked',
  };
}

export const agyUsageLimitsProvider: UsageLimitsProvider = {
  id: 'agy',

  getCachedSnapshots(context: LimitsContext): readonly UsageLimitSnapshot[] {
    const access = resolveRunnerAccess({
      backendId: 'agy',
      operation: 'limits',
      securedMode: context.securedMode,
      config: context.config,
    });
    if (!access.allowed) { return []; }
    const entry = getCliBackendEntry(context.config, 'agy');
    const executable = findExecutableOnPath(entry?.binaryPath ?? 'agy');
    if (!executable) { return []; }
    const key = buildCacheKey('agy', executable, context.scopeKey, access.policyRevision);
    return getCachedEntry(key) ?? [notCheckedSnapshot()];
  },

  async getCachedSnapshotsAsync(context: LimitsContext): Promise<readonly UsageLimitSnapshot[]> {
    // Fail closed in securedMode BEFORE reading L1 or L2 cache.
    const access = resolveRunnerAccess({
      backendId: 'agy',
      operation: 'limits',
      securedMode: context.securedMode,
      config: context.config,
    });
    if (!access.allowed) { return []; }
    const entry = getCliBackendEntry(context.config, 'agy');
    const executable = findExecutableOnPath(entry?.binaryPath ?? 'agy');
    if (!executable) { return []; }
    const key = buildCacheKey('agy', executable, context.scopeKey, access.policyRevision);
    const l1 = getCachedEntry(key);
    if (l1 && l1.every((s) => !s.stale)) {
      return l1;
    }
    const l2Entry = await readSharedCacheEntry(context.cache, key);
    if (l2Entry) {
      const l2 = resolveCachedEntry(l2Entry);
      if (l2) {
        limitsCache.set(key, l2Entry);
        return l2;
      }
    }
    return l1 ?? [notCheckedSnapshot()];
  },

  async refreshSnapshots(context: LimitsContext, backendId: AgentBackendId): Promise<readonly UsageLimitSnapshot[]> {
    if (backendId !== 'agy') {
      return [unsupportedSnapshot(backendId)];
    }
    const access = resolveRunnerAccess({
      backendId: 'agy',
      operation: 'limits',
      securedMode: context.securedMode,
      config: context.config,
    });
    if (!access.allowed) {
      return [{
        schemaVersion: 1,
        source: 'agy',
        scope: 'runner',
        enforcement: 'advisory',
        backendId: 'agy',
        status: 'unavailable',
        stale: false,
        windows: [],
        code: access.code ?? 'KB_AUTH_FORBIDDEN',
      }];
    }
    const entry = getCliBackendEntry(context.config, 'agy');
    const executable = findExecutableOnPath(entry?.binaryPath ?? 'agy');
    if (!executable) {
      return [{
        schemaVersion: 1,
        source: 'agy',
        scope: 'runner',
        enforcement: 'advisory',
        backendId: 'agy',
        status: 'unavailable',
        stale: false,
        windows: [],
        code: 'backend_binary_missing',
      }];
    }

    const policyRevision = computeRunnerPolicyRevision(context.config, 'agy');
    const key = buildCacheKey('agy', executable, context.scopeKey, policyRevision);
    const existingInflight = inflightRefreshes.get(key);
    if (existingInflight) {
      return existingInflight;
    }

    const promise = (async (): Promise<readonly UsageLimitSnapshot[]> => {
      const probe = await runBoundedCliProbe(executable, ['usage'], LIMITS_PROBE_TIMEOUT_MS);
      const now = Date.now();
      const observedAt = new Date(now).toISOString();

      if (probe.timedOut || probe.spawnError || probe.exitCode !== 0) {
        const previous = limitsCache.get(key) ?? await readSharedCacheEntry(context.cache, key);
        if (previous && !previous.negative && now < previous.staleUntilMs) {
          limitsCache.set(key, previous);
          return previous.snapshots.map((snap) => ({ ...snap, stale: true }));
        }
        const failSnapshot: UsageLimitSnapshot = {
          schemaVersion: 1,
          source: 'agy',
          scope: 'runner',
          enforcement: 'advisory',
          backendId: 'agy',
          status: 'unavailable',
          observedAt,
          stale: false,
          windows: [],
          code: probe.timedOut ? 'limits_timeout' : 'limits_probe_failed',
        };
        const failEntry: CachedEntry = {
          snapshots: [failSnapshot],
          observedAtMs: now,
          expiresAtMs: now + LIMITS_NEGATIVE_TTL_MS,
          staleUntilMs: now + LIMITS_NEGATIVE_TTL_MS,
          negative: true,
        };
        limitsCache.set(key, failEntry);
        await writeSharedCacheEntry(context.cache, key, failEntry, LIMITS_NEGATIVE_TTL_MS);
        return [failSnapshot];
      }

      const snapshots = parseAgyUsageOutput(probe.stdout, observedAt);
      const allFailed = snapshots.every((s) => s.status === 'unavailable');
      const ttlMs = allFailed ? LIMITS_NEGATIVE_TTL_MS : LIMITS_STALE_MAX_MS;
      const nextEntry: CachedEntry = {
        snapshots,
        observedAtMs: now,
        expiresAtMs: now + (allFailed ? LIMITS_NEGATIVE_TTL_MS : LIMITS_CACHE_TTL_MS),
        staleUntilMs: now + ttlMs,
        negative: allFailed,
      };
      limitsCache.set(key, nextEntry);
      await writeSharedCacheEntry(context.cache, key, nextEntry, ttlMs);
      return snapshots;
    })();

    inflightRefreshes.set(key, promise);
    try {
      return await promise;
    } finally {
      inflightRefreshes.delete(key);
    }
  },
};

const DEFAULT_PROVIDERS: readonly UsageLimitsProvider[] = Object.freeze([agyUsageLimitsProvider]);

export function getAgentLimits(
  context: LimitsContext,
  providers: readonly UsageLimitsProvider[] = DEFAULT_PROVIDERS,
): AgentLimitsResponse {
  const snapshots: UsageLimitSnapshot[] = [];
  if (context.backendId && context.backendId !== 'agy') {
    const access = resolveRunnerAccess({
      backendId: context.backendId,
      operation: 'limits',
      securedMode: context.securedMode,
      config: context.config,
    });
    if (access.allowed) {
      snapshots.push(unsupportedSnapshot(context.backendId));
    }
  }
  for (const provider of providers) {
    if (context.backendId && provider.id !== context.backendId && provider.id === 'agy') {
      continue;
    }
    snapshots.push(...provider.getCachedSnapshots(context));
  }
  return {
    schemaVersion: 1,
    snapshots,
    effective: computeEffectiveLimits(snapshots, {
      backendId: context.backendId,
      modelId: context.modelId,
    }),
  };
}

export async function getAgentLimitsAsync(
  context: LimitsContext,
  providers: readonly UsageLimitsProvider[] = DEFAULT_PROVIDERS,
): Promise<AgentLimitsResponse> {
  const snapshots: UsageLimitSnapshot[] = [];
  if (context.backendId && context.backendId !== 'agy') {
    const access = resolveRunnerAccess({
      backendId: context.backendId,
      operation: 'limits',
      securedMode: context.securedMode,
      config: context.config,
    });
    if (access.allowed) {
      snapshots.push(unsupportedSnapshot(context.backendId));
    }
  }
  for (const provider of providers) {
    if (context.backendId && provider.id !== context.backendId && provider.id === 'agy') {
      continue;
    }
    const items = provider.getCachedSnapshotsAsync
      ? await provider.getCachedSnapshotsAsync(context)
      : provider.getCachedSnapshots(context);
    snapshots.push(...items);
  }
  return {
    schemaVersion: 1,
    snapshots,
    effective: computeEffectiveLimits(snapshots, {
      backendId: context.backendId,
      modelId: context.modelId,
    }),
  };
}

export async function refreshBackendLimits(
  context: LimitsContext,
  backendId: AgentBackendId,
  providers: readonly UsageLimitsProvider[] = DEFAULT_PROVIDERS,
): Promise<AgentLimitsResponse> {
  const provider = providers.find((p) => p.id === backendId && typeof p.refreshSnapshots === 'function');
  const refreshed = provider
    ? await provider.refreshSnapshots!(context, backendId)
    : [unsupportedSnapshot(backendId)];
  return {
    schemaVersion: 1,
    snapshots: refreshed,
    effective: computeEffectiveLimits(refreshed, {
      backendId,
      modelId: context.modelId,
    }),
  };
}
