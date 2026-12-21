/**
 * @module @kb-labs/gateway-app/llm/budget-guard
 *
 * Atomic LLM token, request-rate, and spend circuit-breaker backed by IKVStore
 * atomic counters (`incr` + self-healing `expire`), with a synchronous in-process
 * fallback when no KV store is configured.
 */

import type { IKVStore } from '@kb-labs/core-platform/adapters';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MICRO_USD_PER_USD = 1_000_000;

export interface LlmBudgetConfig {
  maxTokensPerRequest: number;
  tenantRpm: number;
  tenantDailyMaxRequests: number;
  tenantDailyMaxTokens: number;
  globalDailyMaxTokens: number;
  globalDailySpendCapUsd: number;
  estimatedUsdPer1kTokens: number;
}

export interface LlmBudgetReservation {
  readonly estimatedTokens: number;
  readonly estimatedMicroUsd: number;
  commit(actualTokens?: number, actualCostUsd?: number): Promise<void>;
  release(): Promise<void>;
}

export type LlmBudgetResult =
  | { allowed: true; reservation: LlmBudgetReservation }
  | { allowed: false; retryAfterSec: number; reason: string };

export interface LlmBudgetGuard {
  reserve(input: {
    tenantId: string;
    estimatedInputTokens: number;
    requestedMaxTokens?: number;
  }): Promise<LlmBudgetResult>;
}

export interface LlmBudgetGuardOptions {
  kv?: Pick<IKVStore, 'incr' | 'expire' | 'ttl'>;
  config?: Partial<LlmBudgetConfig>;
  now?: () => number;
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) { return fallback; }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parsePositiveFloatEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) { return fallback; }
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveLlmBudgetConfig(overrides?: Partial<LlmBudgetConfig>): LlmBudgetConfig {
  return {
    maxTokensPerRequest: overrides?.maxTokensPerRequest ?? parsePositiveIntEnv('KB_LLM_MAX_TOKENS_PER_REQUEST', 16_384),
    tenantRpm: overrides?.tenantRpm ?? parsePositiveIntEnv('KB_LLM_TENANT_RPM', 60),
    tenantDailyMaxRequests: overrides?.tenantDailyMaxRequests ?? parsePositiveIntEnv('KB_LLM_TENANT_DAILY_MAX_REQUESTS', 2_000),
    tenantDailyMaxTokens: overrides?.tenantDailyMaxTokens ?? parsePositiveIntEnv('KB_LLM_TENANT_DAILY_MAX_TOKENS', 500_000),
    globalDailyMaxTokens: overrides?.globalDailyMaxTokens ?? parsePositiveIntEnv('KB_LLM_GLOBAL_DAILY_MAX_TOKENS', 5_000_000),
    globalDailySpendCapUsd: overrides?.globalDailySpendCapUsd ?? parsePositiveFloatEnv('KB_LLM_GLOBAL_DAILY_SPEND_CAP_USD', 25),
    estimatedUsdPer1kTokens: overrides?.estimatedUsdPer1kTokens ?? parsePositiveFloatEnv('KB_LLM_ESTIMATED_USD_PER_1K_TOKENS', 0.01),
  };
}

export function estimateTextTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function utcMinuteBucket(nowMs: number): string {
  return String(Math.floor(nowMs / MINUTE_MS));
}

function secondsUntilNextUtcDay(nowMs: number): number {
  const nextDay = Math.floor(nowMs / DAY_MS + 1) * DAY_MS;
  return Math.max(1, Math.ceil((nextDay - nowMs) / 1000));
}

function secondsUntilNextMinute(nowMs: number): number {
  const nextMin = Math.floor(nowMs / MINUTE_MS + 1) * MINUTE_MS;
  return Math.max(1, Math.ceil((nextMin - nowMs) / 1000));
}

interface CounterEntry {
  value: number;
  expiresAt: number;
}

class InMemoryAtomicCounter {
  private readonly store = new Map<string, CounterEntry>();

  constructor(private readonly now: () => number) {}

  async incr(key: string, delta: number): Promise<number> {
    const nowMs = this.now();
    const existing = this.store.get(key);
    if (!existing || existing.expiresAt <= nowMs) {
      const next = delta;
      this.store.set(key, { value: next, expiresAt: nowMs + DAY_MS });
      return next;
    }
    existing.value += delta;
    return existing.value;
  }

  async expire(key: string, ttlMs: number): Promise<boolean> {
    const existing = this.store.get(key);
    if (!existing) { return false; }
    existing.expiresAt = this.now() + ttlMs;
    return true;
  }

  async ttl(key: string): Promise<number | null> {
    const existing = this.store.get(key);
    if (!existing) { return null; }
    const remaining = existing.expiresAt - this.now();
    if (remaining <= 0) {
      this.store.delete(key);
      return null;
    }
    return remaining;
  }
}

export function createLlmBudgetGuard(options: LlmBudgetGuardOptions = {}): LlmBudgetGuard {
  const config = resolveLlmBudgetConfig(options.config);
  const now = options.now ?? Date.now;
  const kv = options.kv ?? new InMemoryAtomicCounter(now);
  const globalDailySpendCapMicroUsd = Math.floor(config.globalDailySpendCapUsd * MICRO_USD_PER_USD);

  async function atomicIncrWithTtl(key: string, delta: number, ttlMs: number): Promise<number> {
    const next = await kv.incr(key, delta);
    if (delta > 0 && (next === delta || (await kv.ttl(key)) === null)) {
      await kv.expire(key, ttlMs);
    }
    return next;
  }

  async function rollback(entries: Array<{ key: string; delta: number }>): Promise<void> {
    for (const entry of entries) {
      if (entry.delta > 0) {
        await kv.incr(entry.key, -entry.delta).catch(() => {});
      }
    }
  }

  function estimateMicroUsd(tokens: number): number {
    return Math.max(1, Math.ceil((tokens / 1000) * config.estimatedUsdPer1kTokens * MICRO_USD_PER_USD));
  }

  return {
    async reserve(input): Promise<LlmBudgetResult> {
      const requestedMaxTokens = input.requestedMaxTokens ?? Math.min(2048, config.maxTokensPerRequest);
      if (!Number.isFinite(requestedMaxTokens) || requestedMaxTokens < 1 || requestedMaxTokens > config.maxTokensPerRequest) {
        return {
          allowed: false,
          retryAfterSec: 60,
          reason: `Requested max_tokens exceeds per-request limit (${config.maxTokensPerRequest}).`,
        };
      }

      const estimatedInputTokens = Math.max(0, Math.ceil(input.estimatedInputTokens));
      const estimatedTokens = estimatedInputTokens + Math.ceil(requestedMaxTokens);
      const estimatedCostMicroUsd = estimateMicroUsd(estimatedTokens);

      const nowMs = now();
      const day = utcDayKey(nowMs);
      const minute = utcMinuteBucket(nowMs);
      const tenantSeg = encodeURIComponent(input.tenantId || 'default');

      const rpmKey = `llm:budget:rpm:${tenantSeg}:${minute}`;
      const tenantReqKey = `llm:budget:req:${tenantSeg}:${day}`;
      const tenantTokKey = `llm:budget:tok:${tenantSeg}:${day}`;
      const globalTokKey = `llm:budget:tok:global:${day}`;
      const globalUsdKey = `llm:budget:usd:global:${day}`;

      const applied: Array<{ key: string; delta: number }> = [];

      const rpm = await atomicIncrWithTtl(rpmKey, 1, MINUTE_MS * 2);
      applied.push({ key: rpmKey, delta: 1 });
      if (rpm > config.tenantRpm) {
        await rollback(applied);
        return {
          allowed: false,
          retryAfterSec: secondsUntilNextMinute(nowMs),
          reason: `Tenant LLM RPM cap exceeded (${config.tenantRpm}/min).`,
        };
      }

      const tenantReqs = await atomicIncrWithTtl(tenantReqKey, 1, DAY_MS * 2);
      applied.push({ key: tenantReqKey, delta: 1 });
      if (tenantReqs > config.tenantDailyMaxRequests) {
        await rollback(applied);
        return {
          allowed: false,
          retryAfterSec: secondsUntilNextUtcDay(nowMs),
          reason: `Tenant daily LLM request cap exceeded (${config.tenantDailyMaxRequests}/day).`,
        };
      }

      const tenantTokens = await atomicIncrWithTtl(tenantTokKey, estimatedTokens, DAY_MS * 2);
      applied.push({ key: tenantTokKey, delta: estimatedTokens });
      if (tenantTokens > config.tenantDailyMaxTokens) {
        await rollback(applied);
        return {
          allowed: false,
          retryAfterSec: secondsUntilNextUtcDay(nowMs),
          reason: `Tenant daily LLM token cap exceeded (${config.tenantDailyMaxTokens}/day).`,
        };
      }

      const globalTokens = await atomicIncrWithTtl(globalTokKey, estimatedTokens, DAY_MS * 2);
      applied.push({ key: globalTokKey, delta: estimatedTokens });
      if (globalTokens > config.globalDailyMaxTokens) {
        await rollback(applied);
        return {
          allowed: false,
          retryAfterSec: secondsUntilNextUtcDay(nowMs),
          reason: `Global daily LLM token cap exceeded (${config.globalDailyMaxTokens}/day).`,
        };
      }

      const globalMicroUsd = await atomicIncrWithTtl(globalUsdKey, estimatedCostMicroUsd, DAY_MS * 2);
      applied.push({ key: globalUsdKey, delta: estimatedCostMicroUsd });
      if (globalMicroUsd > globalDailySpendCapMicroUsd) {
        await rollback(applied);
        return {
          allowed: false,
          retryAfterSec: secondsUntilNextUtcDay(nowMs),
          reason: `Global daily LLM spend cap exceeded ($${config.globalDailySpendCapUsd}/day).`,
        };
      }

      let settled = false;
      const reservation: LlmBudgetReservation = {
        estimatedTokens,
        estimatedMicroUsd: estimatedCostMicroUsd,
        async commit(actualTokens?: number, actualCostUsd?: number): Promise<void> {
          if (settled) { return; }
          settled = true;
          if (actualTokens !== undefined && Number.isFinite(actualTokens) && actualTokens >= 0) {
            const tokenDelta = Math.ceil(actualTokens) - estimatedTokens;
            if (tokenDelta !== 0) {
              await kv.incr(tenantTokKey, tokenDelta).catch(() => {});
              await kv.incr(globalTokKey, tokenDelta).catch(() => {});
            }
          }
          const finalMicroUsd =
            actualCostUsd !== undefined && Number.isFinite(actualCostUsd) && actualCostUsd >= 0
              ? Math.ceil(actualCostUsd * MICRO_USD_PER_USD)
              : actualTokens !== undefined && Number.isFinite(actualTokens) && actualTokens >= 0
                ? estimateMicroUsd(Math.ceil(actualTokens))
                : estimatedCostMicroUsd;
          const usdDelta = finalMicroUsd - estimatedCostMicroUsd;
          if (usdDelta !== 0) {
            await kv.incr(globalUsdKey, usdDelta).catch(() => {});
          }
        },
        async release(): Promise<void> {
          if (settled) { return; }
          settled = true;
          await rollback(applied);
        },
      };

      return { allowed: true, reservation };
    },
  };
}
