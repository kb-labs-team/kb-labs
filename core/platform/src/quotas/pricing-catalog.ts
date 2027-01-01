/**
 * @module @kb-labs/core-platform/quotas/pricing-catalog
 *
 * Authoritative, provider-aware, revision-validated model & embedding pricing
 * catalog (ADR-0076 Rev 11, S-505).
 *
 * Precedence:
 *   override > config > trusted provider costUsd > builtin > fallback_max > unknown
 *
 * Key invariants:
 * - Zero floating-point arithmetic in financial calculations (exact BigInt femto_usd).
 * - String-only decimal inputs validated against <= 9 fractional digits and <= $10,000 / 1M.
 * - Provider-aware canonical key `(installationId, resource, providerKey, modelPattern)`.
 * - Exact match > dated snapshot > longest literal prefix (>= 2 chars) per `(source, providerKey)`.
 * - `restore_builtin_tombstone` suppresses `config_seed` for that key across restarts.
 * - `pricing:${installationId}` in `quota_policy_revisions` guards `tx1` against stale snapshots.
 * - Scoped `quota_unpriced_observations` never leak private model names across tenants.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { IDocumentDatabase, IDocumentTransaction } from '../adapters/database.js';
import { createErrorEnvelope } from '../error-envelope/catalog.js';
import { ErrorEnvelopeError } from '../error-envelope/types.js';
import {
  parseExactDecimalToFemtoUsd,
  ratePer1MToFemtoPerToken,
} from './femto-math.js';
import {
  QUOTA_COLLECTIONS,
  type PricingDecision,
  type PricingMatchKind,
  type PricingResource,
  type PricingSource,
  type QuotaPolicyRevisionRecord,
  type QuotaPricingCatalogRecord,
  type QuotaUnpricedObservationRecord,
  type SerializedPricingRatesFemto,
  type SerializedPricingRatesPer1MUsd,
  type UnpricedObservationOutcome,
} from './types.js';

export const BUILTIN_PRICING_CATALOG_VERSION = '2027.01.1';
export const MAX_RATE_PER_1M_USD_FEMTO = 10_000n * 1_000_000_000_000_000n; // $10,000 per 1M
export const MAX_UNPRICED_OBSERVATIONS_PER_TENANT = 200;
export const DEFAULT_PRICING_CACHE_TTL_MS = 1_000;
export const GLOBAL_PROVIDER_KEY = '*';

const MODEL_PATTERN_MAX_LEN = 128;
const PROVIDER_KEY_MAX_LEN = 64;
const PROVIDER_KEY_RE = /^(?:\*|[a-z0-9][a-z0-9._-]{0,63})$/;
const CONTROL_OR_WS_RE = /[\x00-\x20\x7f]/;
const DATED_SNAPSHOT_SUFFIX_RE = /^-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{4}-preview)$/;
const STRICT_RATE_RE = /^(?:0|[1-9]\d{0,4})(?:\.\d{1,9})?$/;

export const ZERO_RATES_FEMTO: SerializedPricingRatesFemto = Object.freeze({
  uncachedInputFemtoPerToken: '0',
  visibleOutputFemtoPerToken: '0',
  cacheReadFemtoPerToken: '0',
  cacheWrite5mFemtoPerToken: '0',
  cacheWrite1hFemtoPerToken: '0',
  reasoningOutputFemtoPerToken: '0',
});

export const BUILTIN_LLM_RATES_PER_1M: Readonly<Record<string, SerializedPricingRatesPer1MUsd>> =
  Object.freeze({
    'gpt-4o-mini': { input: '0.15', output: '0.60', cachedInput: '0.075' },
    'gpt-4o': { input: '2.50', output: '10', cachedInput: '1.25' },
    'gpt-4-turbo': { input: '10', output: '30' },
    'gpt-4': { input: '30', output: '60' },
    'gpt-3.5-turbo': { input: '0.50', output: '1.50' },
    'claude-3-opus': { input: '15', output: '75' },
    'claude-3-sonnet': { input: '3', output: '15' },
    'claude-3-haiku': { input: '0.25', output: '1.25' },
    'gpt-6-luna': { input: '2.50', output: '10', cachedInput: '1.25' },
    'gpt-6-astra': { input: '5', output: '20', cachedInput: '2.50' },
    'gpt-6-sol': { input: '5', output: '20', cachedInput: '2.50' },
    'gpt-6.1-sol': { input: '5', output: '20', cachedInput: '2.50' },
    'gpt-6.1-terra': { input: '3', output: '12', cachedInput: '1.50' },
    'gpt-5.6-luna': { input: '2', output: '8', cachedInput: '1' },
    'gpt-5.6-terra': { input: '2.50', output: '10', cachedInput: '1.25' },
    'gpt-5.6-sol': { input: '4', output: '16', cachedInput: '2' },
    'codex-auto-review': { input: '2.50', output: '10', cachedInput: '1.25' },
    'gpt-4.1': { input: '2', output: '8', cachedInput: '0.50' },
    'gpt-4.1-mini': { input: '0.40', output: '1.60', cachedInput: '0.10' },
    'gpt-4.1-nano': { input: '0.10', output: '0.40', cachedInput: '0.025' },
    'o3': { input: '2', output: '8', cachedInput: '0.50' },
    'o3-mini': { input: '1.10', output: '4.40', cachedInput: '0.55' },
    'o4-mini': { input: '1.10', output: '4.40', cachedInput: '0.275' },
    'claude-opus-4': { input: '15', output: '75', cachedInput: '1.50' },
    'claude-opus-4-5': { input: '5', output: '25', cachedInput: '0.50' },
    'claude-sonnet-4': { input: '3', output: '15', cachedInput: '0.30' },
    'claude-sonnet-4-5': { input: '3', output: '15', cachedInput: '0.30' },
    'claude-haiku-4-5': { input: '1', output: '5', cachedInput: '0.10' },
    'gemini-3-flash': { input: '0.30', output: '2.50', cachedInput: '0.075' },
    'gemini-3.5-flash-lite': { input: '0.10', output: '0.40', cachedInput: '0.025' },
    'gemini-3.1-flash-lite': { input: '0.10', output: '0.40', cachedInput: '0.025' },
    'gemini-2.5-pro': { input: '1.25', output: '10', cachedInput: '0.312' },
    'gemini-2.5-flash': { input: '0.30', output: '2.50', cachedInput: '0.075' },
  });

export const BUILTIN_EMBEDDING_RATES_PER_1M: Readonly<Record<string, SerializedPricingRatesPer1MUsd>> =
  Object.freeze({
    'text-embedding-3-small': { input: '0.02' },
    'text-embedding-3-large': { input: '0.13' },
    'text-embedding-ada-002': { input: '0.10' },
  });

export function pricingRevisionKey(installationId: string): string {
  return `pricing:${installationId}`;
}

export function throwInvalidPricingRate(field: string, value: string, reason: string): never {
  throw new ErrorEnvelopeError(
    createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
      details: {
        field,
        value: value.slice(0, 128),
        reason,
      },
    }),
  );
}

export function throwPricingPreconditionFailed(expectedRevision: string, currentRevision: string): never {
  throw new ErrorEnvelopeError(
    createErrorEnvelope('KB_QUOTA_PRICING_PRECONDITION_FAILED', {
      details: { expectedRevision, currentRevision },
    }),
  );
}

export function throwPricingRevisionConflict(expectedRevision: string, currentRevision: string): never {
  throw new ErrorEnvelopeError(
    createErrorEnvelope('KB_QUOTA_PRICING_REVISION_CONFLICT', {
      details: { expectedRevision, currentRevision },
    }),
  );
}

export function canonicalizeProviderKey(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') {
    return GLOBAL_PROVIDER_KEY;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized.length > PROVIDER_KEY_MAX_LEN || !PROVIDER_KEY_RE.test(normalized)) {
    throwInvalidPricingRate(
      'providerKey',
      raw,
      'Provider key must be "*" or 1..64 lowercase ASCII letters, digits, ".", "_", or "-".',
    );
  }
  return normalized;
}

export function validateModelOrPattern(
  raw: string,
  opts: { allowPattern?: boolean } = {},
): { normalized: string; isPattern: boolean; prefix: string } {
  if (typeof raw !== 'string') {
    throwInvalidPricingRate('modelPattern', String(raw), 'Model identifier must be a string.');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MODEL_PATTERN_MAX_LEN) {
    throwInvalidPricingRate(
      'modelPattern',
      raw,
      `Model identifier length must be between 1 and ${MODEL_PATTERN_MAX_LEN} characters.`,
    );
  }
  if (CONTROL_OR_WS_RE.test(trimmed)) {
    throwInvalidPricingRate(
      'modelPattern',
      raw,
      'Model identifier must not contain whitespace or control characters.',
    );
  }
  if (trimmed.includes('${') || trimmed.includes('}}')) {
    throwInvalidPricingRate(
      'modelPattern',
      raw,
      'Model identifier must not contain unresolved template placeholders.',
    );
  }
  const normalized = trimmed.toLowerCase();
  const starIdx = normalized.indexOf('*');
  if (starIdx === -1) {
    return { normalized, isPattern: false, prefix: normalized };
  }
  if (opts.allowPattern === false) {
    throwInvalidPricingRate(
      'model',
      raw,
      'Wildcard "*" is not allowed for exact model identifiers; use pattern instead.',
    );
  }
  if (starIdx !== normalized.length - 1) {
    throwInvalidPricingRate(
      'modelPattern',
      raw,
      'Wildcard "*" is only allowed at the end of a literal prefix pattern.',
    );
  }
  const prefix = normalized.slice(0, -1);
  if (prefix.length < 2) {
    throwInvalidPricingRate(
      'modelPattern',
      raw,
      'Prefix pattern must have at least 2 literal characters before "*". Bare "*" is forbidden.',
    );
  }
  return { normalized, isPattern: true, prefix };
}

export function buildCanonicalPricingKey(
  resource: PricingResource,
  providerKey: string,
  modelPattern: string,
): string {
  return `${resource}::${providerKey}::${modelPattern}`;
}

export function validateRateStringPer1MUsd(raw: unknown, field: string): {
  decimal: string;
  femtoPerToken: bigint;
} {
  if (typeof raw !== 'string') {
    throwInvalidPricingRate(
      field,
      String(raw),
      `Rate "${field}" must be a base-10 decimal string.`,
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 32) {
    throwInvalidPricingRate(field, raw, `Rate "${field}" must be a concise decimal string.`);
  }
  if (trimmed.startsWith('-')) {
    throwInvalidPricingRate(field, raw, `Rate "${field}" cannot be negative.`);
  }
  if (trimmed.includes('e') || trimmed.includes('E')) {
    throwInvalidPricingRate(field, raw, `Scientific notation is not allowed for "${field}".`);
  }
  if (!STRICT_RATE_RE.test(trimmed)) {
    throwInvalidPricingRate(
      field,
      raw,
      `Rate "${field}" must be a valid non-negative decimal with at most 9 fractional digits.`,
    );
  }
  let ratePer1MFemto: bigint;
  let femtoPerToken: bigint;
  try {
    ratePer1MFemto = parseExactDecimalToFemtoUsd(trimmed, {
      maxFractionalDigits: 9,
      allowZero: true,
    });
    if (ratePer1MFemto > MAX_RATE_PER_1M_USD_FEMTO) {
      throwInvalidPricingRate(
        field,
        raw,
        `Rate "${field}" exceeds the maximum allowed $10,000 per 1M tokens.`,
      );
    }
    femtoPerToken = ratePer1MToFemtoPerToken(trimmed);
  } catch (err) {
    if (err instanceof ErrorEnvelopeError) {
      throw err;
    }
    throwInvalidPricingRate(
      field,
      raw,
      err instanceof Error ? err.message : 'Invalid decimal rate.',
    );
  }
  return { decimal: trimmed, femtoPerToken };
}

export function compileRatesPer1MUsd(
  resource: PricingResource,
  rates: SerializedPricingRatesPer1MUsd,
): {
  ratesPer1MUsd: SerializedPricingRatesPer1MUsd;
  ratesFemto: SerializedPricingRatesFemto;
  isFree: boolean;
} {
  const input = validateRateStringPer1MUsd(rates.input, 'input');
  if (resource === 'embeddings') {
    const isFree = input.femtoPerToken === 0n;
    return {
      ratesPer1MUsd: { input: input.decimal },
      ratesFemto: {
        uncachedInputFemtoPerToken: input.femtoPerToken.toString(),
        visibleOutputFemtoPerToken: '0',
        cacheReadFemtoPerToken: input.femtoPerToken.toString(),
        cacheWrite5mFemtoPerToken: input.femtoPerToken.toString(),
        cacheWrite1hFemtoPerToken: input.femtoPerToken.toString(),
        reasoningOutputFemtoPerToken: '0',
      },
      isFree,
    };
  }

  if (rates.output === undefined) {
    throwInvalidPricingRate('output', '', 'Output token rate is required for LLM tariffs.');
  }
  const output = validateRateStringPer1MUsd(rates.output, 'output');
  const cached =
    rates.cachedInput !== undefined && rates.cachedInput !== ''
      ? validateRateStringPer1MUsd(rates.cachedInput, 'cachedInput')
      : undefined;
  const write5m =
    rates.cacheWrite5m !== undefined && rates.cacheWrite5m !== ''
      ? validateRateStringPer1MUsd(rates.cacheWrite5m, 'cacheWrite5m')
      : undefined;
  const write1h =
    rates.cacheWrite1h !== undefined && rates.cacheWrite1h !== ''
      ? validateRateStringPer1MUsd(rates.cacheWrite1h, 'cacheWrite1h')
      : undefined;
  const reasoning =
    rates.reasoningOutput !== undefined && rates.reasoningOutput !== ''
      ? validateRateStringPer1MUsd(rates.reasoningOutput, 'reasoningOutput')
      : undefined;

  const effectiveCached = cached?.femtoPerToken ?? input.femtoPerToken;
  const effectiveWrite5m = write5m?.femtoPerToken ?? input.femtoPerToken;
  const effectiveWrite1h = write1h?.femtoPerToken ?? input.femtoPerToken;
  const effectiveReasoning = reasoning?.femtoPerToken ?? output.femtoPerToken;

  const isFree =
    input.femtoPerToken === 0n &&
    output.femtoPerToken === 0n &&
    effectiveCached === 0n &&
    effectiveWrite5m === 0n &&
    effectiveWrite1h === 0n &&
    effectiveReasoning === 0n;

  return {
    ratesPer1MUsd: {
      input: input.decimal,
      output: output.decimal,
      ...(cached ? { cachedInput: cached.decimal } : {}),
      ...(write5m ? { cacheWrite5m: write5m.decimal } : {}),
      ...(write1h ? { cacheWrite1h: write1h.decimal } : {}),
      ...(reasoning ? { reasoningOutput: reasoning.decimal } : {}),
    },
    ratesFemto: {
      uncachedInputFemtoPerToken: input.femtoPerToken.toString(),
      visibleOutputFemtoPerToken: output.femtoPerToken.toString(),
      cacheReadFemtoPerToken: effectiveCached.toString(),
      cacheWrite5mFemtoPerToken: effectiveWrite5m.toString(),
      cacheWrite1hFemtoPerToken: effectiveWrite1h.toString(),
      reasoningOutputFemtoPerToken: effectiveReasoning.toString(),
    },
    isFree,
  };
}

function expandScientificDecimalString(raw: string): string | undefined {
  const match = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(raw);
  if (!match) {
    return undefined;
  }
  const intPart = match[1]!;
  const fracPart = match[2] ?? '';
  const exp = Number.parseInt(match[3]!, 10);
  if (!Number.isInteger(exp) || exp < -30 || exp > 30) {
    return undefined;
  }
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

/**
 * Parse a provider-reported USD cost (string or finite non-negative number)
 * into exact `femto_usd` preserving up to 15 fractional digits (zero `toFixed(9)` loss).
 */
export function parseProviderCostUsdToFemto(
  raw: string | number | undefined,
): { costUsdString: string; costFemto: bigint } | undefined {
  if (raw === undefined) {
    return undefined;
  }
  let rawStr: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) {
      return undefined;
    }
    rawStr = String(raw);
  } else if (typeof raw === 'string') {
    rawStr = raw.trim();
    if (!rawStr || rawStr.startsWith('-')) {
      return undefined;
    }
  } else {
    return undefined;
  }
  if (rawStr.includes('e') || rawStr.includes('E')) {
    const expanded = expandScientificDecimalString(rawStr);
    if (!expanded) {
      return undefined;
    }
    rawStr = expanded;
  }
  try {
    const costFemto = parseExactDecimalToFemtoUsd(rawStr, {
      maxFractionalDigits: 15,
      allowZero: true,
    });
    return { costUsdString: rawStr, costFemto };
  } catch {
    return undefined;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// CANONICAL DISJOINT 6-BUCKET TOKEN NORMALIZER & CALCULATOR
// ═══════════════════════════════════════════════════════════════════════════

export interface DisjointLlmTokenUsage {
  uncachedInputTokens: number;
  cachedReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  visibleOutputTokens: number;
  reasoningOutputTokens: number;
}

export interface RawProviderLlmUsageInput {
  promptTokens?: number;
  completionTokens?: number;
  billablePromptTokens?: number;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningOutputTokens?: number;
  reasoningTokens?: number;
  /** True when `promptTokens` already includes `cacheReadTokens` (OpenAI-style). Defaults to true when `billablePromptTokens` is absent. */
  promptIncludesCacheRead?: boolean;
  /** True when `promptTokens` already includes `cacheWriteTokens` (`cacheWrite5mTokens + cacheWrite1hTokens`). Defaults to false. */
  promptIncludesCacheWrite?: boolean;
  /** True when `completionTokens` already includes `reasoningOutputTokens` (OpenAI-style). Defaults to true. */
  completionIncludesReasoning?: boolean;
  providerUsage?: Record<string, unknown>;
}

function safeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * Normalize provider-specific LLM usage into 6 disjoint non-negative token
 * buckets shared identically by Gateway, REST, Plugin Runtime, and IPC.
 */
export function normalizeDisjointLlmUsage(raw: RawProviderLlmUsageInput): DisjointLlmTokenUsage {
  const nested = raw.providerUsage && typeof raw.providerUsage === 'object' ? raw.providerUsage : undefined;
  const cachedReadTokens = safeNonNegativeInt(raw.cacheReadTokens ?? nested?.cacheReadTokens);
  const cacheWrite5mExplicit = safeNonNegativeInt(raw.cacheWrite5mTokens ?? nested?.cacheWrite5mTokens);
  const cacheWrite1hTokens = safeNonNegativeInt(raw.cacheWrite1hTokens ?? nested?.cacheWrite1hTokens);
  const totalCacheWrite = safeNonNegativeInt(raw.cacheWriteTokens ?? nested?.cacheWriteTokens);
  const cacheWrite5mTokens =
    cacheWrite5mExplicit > 0 || cacheWrite1hTokens > 0
      ? cacheWrite5mExplicit
      : totalCacheWrite;

  let uncachedInputTokens: number;
  const explicitUncached = raw.uncachedInputTokens ?? nested?.uncachedInputTokens;
  if (typeof explicitUncached === 'number' && Number.isFinite(explicitUncached)) {
    uncachedInputTokens = safeNonNegativeInt(explicitUncached);
  } else if (typeof raw.billablePromptTokens === 'number' && Number.isFinite(raw.billablePromptTokens)) {
    uncachedInputTokens = Math.max(0, Math.floor(raw.billablePromptTokens) - cacheWrite5mTokens - cacheWrite1hTokens);
  } else {
    const prompt = safeNonNegativeInt(raw.promptTokens);
    const includesCacheRead =
      raw.promptIncludesCacheRead ??
      (typeof nested?.promptIncludesCacheRead === 'boolean' ? nested.promptIncludesCacheRead : true);
    const includesCacheWrite =
      raw.promptIncludesCacheWrite ??
      (typeof nested?.promptIncludesCacheWrite === 'boolean' ? nested.promptIncludesCacheWrite : false);
    uncachedInputTokens = Math.max(
      0,
      prompt -
        (includesCacheRead ? cachedReadTokens : 0) -
        (includesCacheWrite ? cacheWrite5mTokens + cacheWrite1hTokens : 0),
    );
  }

  const reasoningOutputTokens = safeNonNegativeInt(
    raw.reasoningOutputTokens ??
      raw.reasoningTokens ??
      nested?.reasoningOutputTokens ??
      nested?.reasoningTokens,
  );
  const completion = safeNonNegativeInt(raw.completionTokens);
  const includesReasoning =
    raw.completionIncludesReasoning ??
    (typeof nested?.completionIncludesReasoning === 'boolean' ? nested.completionIncludesReasoning : true);
  const visibleOutputTokens = includesReasoning
    ? Math.max(0, completion - reasoningOutputTokens)
    : completion;

  return {
    uncachedInputTokens,
    cachedReadTokens,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    visibleOutputTokens,
    reasoningOutputTokens,
  };
}

export function totalTokensFromDisjoint(usage: DisjointLlmTokenUsage): bigint {
  return (
    BigInt(usage.uncachedInputTokens) +
    BigInt(usage.cachedReadTokens) +
    BigInt(usage.cacheWrite5mTokens) +
    BigInt(usage.cacheWrite1hTokens) +
    BigInt(usage.visibleOutputTokens) +
    BigInt(usage.reasoningOutputTokens)
  );
}

export function calculateLlmChargeFromRatesFemto(
  rates: SerializedPricingRatesFemto,
  usage: DisjointLlmTokenUsage,
): bigint {
  return (
    BigInt(usage.uncachedInputTokens) * BigInt(rates.uncachedInputFemtoPerToken) +
    BigInt(usage.cachedReadTokens) * BigInt(rates.cacheReadFemtoPerToken) +
    BigInt(usage.cacheWrite5mTokens) * BigInt(rates.cacheWrite5mFemtoPerToken) +
    BigInt(usage.cacheWrite1hTokens) * BigInt(rates.cacheWrite1hFemtoPerToken) +
    BigInt(usage.visibleOutputTokens) * BigInt(rates.visibleOutputFemtoPerToken) +
    BigInt(usage.reasoningOutputTokens) * BigInt(rates.reasoningOutputFemtoPerToken)
  );
}

export function calculateEmbeddingChargeFromRatesFemto(
  rates: SerializedPricingRatesFemto,
  totalTokens: number | bigint,
): bigint {
  const tokens = typeof totalTokens === 'bigint' ? totalTokens : BigInt(Math.max(0, Math.floor(totalTokens)));
  if (tokens <= 0n) {
    return 0n;
  }
  return tokens * BigInt(rates.uncachedInputFemtoPerToken);
}

/**
 * Authoritative settlement cost calculator obeying ADR-0076 Rev 11 precedence:
 *   override / config > trusted provider costUsd > builtin > fallback_max > unknown
 *
 * Returns exact `femto_usd` charge plus any verbatim `reportedProviderCostFemto`
 * observation (even when an explicit override supersedes it).
 */
export function calculateExactPricingChargeFemto(input: {
  decision: PricingDecision;
  llmUsage?: DisjointLlmTokenUsage;
  embeddingTokens?: number | bigint;
  providerCostUsd?: string | number;
}): {
  settledFemto: bigint;
  effectiveSource: PricingSource;
  reportedProviderCostFemto?: string;
} {
  const parsedProvider = parseProviderCostUsdToFemto(input.providerCostUsd);
  const reportedProviderCostFemto = parsedProvider?.costFemto.toString();

  // Explicit operator override or config ALWAYS wins over provider-reported costUsd.
  if (input.decision.source === 'override' || input.decision.source === 'config') {
    const settledFemto = input.decision.isFree
      ? 0n
      : input.decision.resource === 'embeddings'
        ? calculateEmbeddingChargeFromRatesFemto(input.decision.ratesFemto, input.embeddingTokens ?? 0)
        : calculateLlmChargeFromRatesFemto(
            input.decision.ratesFemto,
            input.llmUsage ?? {
              uncachedInputTokens: 0,
              cachedReadTokens: 0,
              cacheWrite5mTokens: 0,
              cacheWrite1hTokens: 0,
              visibleOutputTokens: 0,
              reasoningOutputTokens: 0,
            },
          );
    return {
      settledFemto,
      effectiveSource: input.decision.source,
      ...(reportedProviderCostFemto !== undefined ? { reportedProviderCostFemto } : {}),
    };
  }

  // Trusted provider costUsd beats builtin / fallback_max when no override/config matched.
  if (parsedProvider && input.decision.providerCostPolicy === 'trusted') {
    return {
      settledFemto: parsedProvider.costFemto,
      effectiveSource: 'provider',
      reportedProviderCostFemto: parsedProvider.costFemto.toString(),
    };
  }

  if (!input.decision.isPriced) {
    return {
      settledFemto: 0n,
      effectiveSource: input.decision.source,
      ...(reportedProviderCostFemto !== undefined ? { reportedProviderCostFemto } : {}),
    };
  }

  const settledFemto = input.decision.isFree
    ? 0n
    : input.decision.resource === 'embeddings'
      ? calculateEmbeddingChargeFromRatesFemto(input.decision.ratesFemto, input.embeddingTokens ?? 0)
      : calculateLlmChargeFromRatesFemto(
          input.decision.ratesFemto,
          input.llmUsage ?? {
            uncachedInputTokens: 0,
            cachedReadTokens: 0,
            cacheWrite5mTokens: 0,
            cacheWrite1hTokens: 0,
            visibleOutputTokens: 0,
            reasoningOutputTokens: 0,
          },
        );
  return {
    settledFemto,
    effectiveSource: input.decision.source,
    ...(reportedProviderCostFemto !== undefined ? { reportedProviderCostFemto } : {}),
  };
}

/**
 * Exact USD-per-request preview string for `10,000 in + 2,000 out` (LLM) or
 * `10,000 in` (embeddings) using BigInt arithmetic. Never collapses a tiny
 * positive charge to `"$0.00"`.
 */
export function formatFemtoUsdExact(femto: bigint): string {
  if (femto === 0n) {
    return '$0';
  }
  const negative = femto < 0n;
  const abs = negative ? -femto : femto;
  const whole = abs / 1_000_000_000_000_000n;
  const frac = (abs % 1_000_000_000_000_000n).toString().padStart(15, '0').replace(/0+$/, '');
  const formatted = frac.length > 0 ? `${whole.toString()}.${frac}` : whole.toString();
  return `${negative ? '-' : ''}$${formatted}`;
}

export function computeSampleCostPreviewFemto(
  resource: PricingResource,
  ratesFemto: SerializedPricingRatesFemto,
): bigint {
  if (resource === 'embeddings') {
    return calculateEmbeddingChargeFromRatesFemto(ratesFemto, 10_000);
  }
  return calculateLlmChargeFromRatesFemto(ratesFemto, {
    uncachedInputTokens: 10_000,
    cachedReadTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    visibleOutputTokens: 2_000,
    reasoningOutputTokens: 0,
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// COMPILED IMMUTABLE SNAPSHOT & DETERMINISTIC RESOLVER
// ═══════════════════════════════════════════════════════════════════════════

interface CompiledRuleBucket {
  exact: Map<string, QuotaPricingCatalogRecord>;
  prefixes: Array<{ prefix: string; record: QuotaPricingCatalogRecord }>;
}

interface CompiledLayer {
  byProvider: Map<string, CompiledRuleBucket>;
}

export interface CompiledPricingSnapshot {
  installationId: string;
  catalogRevision: string;
  builtinCatalogVersion: string;
  fetchedAtMs: number;
  rules: QuotaPricingCatalogRecord[];
  layers: Record<PricingResource, {
    override: CompiledLayer;
    tombstone: CompiledLayer;
    config: CompiledLayer;
  }>;
  builtin: Record<PricingResource, Map<string, {
    ratesPer1MUsd: SerializedPricingRatesPer1MUsd;
    ratesFemto: SerializedPricingRatesFemto;
  }>>;
}

function emptyBucket(): CompiledRuleBucket {
  return { exact: new Map(), prefixes: [] };
}

function insertIntoLayer(layer: CompiledLayer, record: QuotaPricingCatalogRecord): void {
  let bucket = layer.byProvider.get(record.providerKey);
  if (!bucket) {
    bucket = emptyBucket();
    layer.byProvider.set(record.providerKey, bucket);
  }
  if (record.isPattern) {
    bucket.prefixes.push({ prefix: record.modelPattern.slice(0, -1), record });
  } else {
    bucket.exact.set(record.modelPattern, record);
  }
}

function finalizeLayer(layer: CompiledLayer): void {
  for (const bucket of layer.byProvider.values()) {
    bucket.prefixes.sort((a, b) => b.prefix.length - a.prefix.length || a.prefix.localeCompare(b.prefix));
  }
}

function matchBucket(
  bucket: CompiledRuleBucket | undefined,
  normalizedModel: string,
): { record: QuotaPricingCatalogRecord; matchKind: PricingMatchKind } | undefined {
  if (!bucket) {
    return undefined;
  }
  // 1. Exact match
  const exact = bucket.exact.get(normalizedModel);
  if (exact) {
    return { record: exact, matchKind: 'exact' };
  }
  // 2. Dated snapshot match (longest base ID first)
  let bestDated: { len: number; record: QuotaPricingCatalogRecord } | undefined;
  for (const [key, record] of bucket.exact.entries()) {
    if (
      normalizedModel.startsWith(key + '-') &&
      DATED_SNAPSHOT_SUFFIX_RE.test(normalizedModel.slice(key.length))
    ) {
      if (!bestDated || key.length > bestDated.len) {
        bestDated = { len: key.length, record };
      }
    }
  }
  if (bestDated) {
    return { record: bestDated.record, matchKind: 'dated_snapshot' };
  }
  // 3. Longest literal prefix
  for (const entry of bucket.prefixes) {
    if (normalizedModel.startsWith(entry.prefix)) {
      return { record: entry.record, matchKind: 'prefix' };
    }
  }
  return undefined;
}

function matchLayer(
  layer: CompiledLayer,
  providerKey: string,
  normalizedModel: string,
): { record: QuotaPricingCatalogRecord; matchKind: PricingMatchKind } | undefined {
  if (providerKey !== GLOBAL_PROVIDER_KEY) {
    const exactProvider = matchBucket(layer.byProvider.get(providerKey), normalizedModel);
    if (exactProvider) {
      return exactProvider;
    }
  }
  return matchBucket(layer.byProvider.get(GLOBAL_PROVIDER_KEY), normalizedModel);
}

function compileBuiltinMap(
  resource: PricingResource,
  table: Readonly<Record<string, SerializedPricingRatesPer1MUsd>>,
): Map<string, { ratesPer1MUsd: SerializedPricingRatesPer1MUsd; ratesFemto: SerializedPricingRatesFemto }> {
  const map = new Map<
    string,
    { ratesPer1MUsd: SerializedPricingRatesPer1MUsd; ratesFemto: SerializedPricingRatesFemto }
  >();
  for (const [model, rates] of Object.entries(table)) {
    const compiled = compileRatesPer1MUsd(resource, rates);
    map.set(model.toLowerCase(), {
      ratesPer1MUsd: compiled.ratesPer1MUsd,
      ratesFemto: compiled.ratesFemto,
    });
  }
  return map;
}

const COMPILED_BUILTIN_LLM = compileBuiltinMap('llm', BUILTIN_LLM_RATES_PER_1M);
const COMPILED_BUILTIN_EMBEDDINGS = compileBuiltinMap('embeddings', BUILTIN_EMBEDDING_RATES_PER_1M);

function matchBuiltin(
  resource: PricingResource,
  normalizedModel: string,
): {
  model: string;
  ratesPer1MUsd: SerializedPricingRatesPer1MUsd;
  ratesFemto: SerializedPricingRatesFemto;
  matchKind: PricingMatchKind;
} | undefined {
  const table = resource === 'embeddings' ? COMPILED_BUILTIN_EMBEDDINGS : COMPILED_BUILTIN_LLM;
  const exact = table.get(normalizedModel);
  if (exact) {
    return { model: normalizedModel, ...exact, matchKind: 'exact' };
  }
  let best:
    | {
        model: string;
        entry: {
          ratesPer1MUsd: SerializedPricingRatesPer1MUsd;
          ratesFemto: SerializedPricingRatesFemto;
        };
        len: number;
      }
    | undefined;
  for (const [key, entry] of table.entries()) {
    if (
      normalizedModel.startsWith(key + '-') &&
      DATED_SNAPSHOT_SUFFIX_RE.test(normalizedModel.slice(key.length))
    ) {
      if (!best || key.length > best.len) {
        best = { model: key, entry, len: key.length };
      }
    }
  }
  if (best) {
    return { model: best.model, ...best.entry, matchKind: 'dated_snapshot' };
  }
  return undefined;
}

export function compilePricingSnapshot(
  installationId: string,
  catalogRevision: string,
  rules: QuotaPricingCatalogRecord[],
  fetchedAtMs = Date.now(),
): CompiledPricingSnapshot {
  const makeResourceLayers = () => ({
    override: { byProvider: new Map<string, CompiledRuleBucket>() },
    tombstone: { byProvider: new Map<string, CompiledRuleBucket>() },
    config: { byProvider: new Map<string, CompiledRuleBucket>() },
  });
  const layers: CompiledPricingSnapshot['layers'] = {
    llm: makeResourceLayers(),
    embeddings: makeResourceLayers(),
  };

  for (const rule of rules) {
    const target = layers[rule.resource];
    if (!target) {
      continue;
    }
    if (rule.kind === 'override') {
      insertIntoLayer(target.override, rule);
    } else if (rule.kind === 'restore_builtin_tombstone') {
      insertIntoLayer(target.tombstone, rule);
    } else if (rule.kind === 'config_seed') {
      insertIntoLayer(target.config, rule);
    }
  }

  for (const resource of ['llm', 'embeddings'] as const) {
    finalizeLayer(layers[resource].override);
    finalizeLayer(layers[resource].tombstone);
    finalizeLayer(layers[resource].config);
  }

  return {
    installationId,
    catalogRevision,
    builtinCatalogVersion: BUILTIN_PRICING_CATALOG_VERSION,
    fetchedAtMs,
    rules: [...rules],
    layers,
    builtin: {
      llm: COMPILED_BUILTIN_LLM,
      embeddings: COMPILED_BUILTIN_EMBEDDINGS,
    },
  };
}

export interface ResolvePricingOptions {
  resource: PricingResource;
  providerKey?: string;
  model: string;
  providerCostPolicy?: 'ignore' | 'trusted';
  fallbackRatePer1MUsd?: string;
}

export interface ExplainPricingResult {
  decision: PricingDecision;
  matchKind?: PricingMatchKind;
  suppressedConfigRuleId?: string;
  shadowedRules: Array<{
    ruleId?: string;
    source: PricingSource;
    providerKey: string;
    pattern: string;
    isFree: boolean;
  }>;
}

export function resolvePricingFromSnapshot(
  snapshot: CompiledPricingSnapshot,
  opts: ResolvePricingOptions,
): ExplainPricingResult {
  const providerKey = canonicalizeProviderKeySafe(opts.providerKey);
  const normalizedModel = opts.model.trim().toLowerCase();
  const providerCostPolicy = opts.providerCostPolicy ?? 'trusted';
  const shadowedRules: ExplainPricingResult['shadowedRules'] = [];

  if (!normalizedModel) {
    return {
      decision: {
        schemaVersion: 1,
        catalogRevision: snapshot.catalogRevision,
        builtinCatalogVersion: snapshot.builtinCatalogVersion,
        providerKey,
        resolvedModel: '',
        resource: opts.resource,
        source: 'unknown',
        isPriced: false,
        isFree: false,
        ratesFemto: ZERO_RATES_FEMTO,
        providerCostPolicy,
      },
      shadowedRules,
    };
  }

  const resLayers = snapshot.layers[opts.resource];
  const overrideMatch = matchLayer(resLayers.override, providerKey, normalizedModel);
  const tombstoneMatch = matchLayer(resLayers.tombstone, providerKey, normalizedModel);
  const configMatch = matchLayer(resLayers.config, providerKey, normalizedModel);
  const builtinMatch = matchBuiltin(opts.resource, normalizedModel);

  if (overrideMatch) {
    if (configMatch) {
      shadowedRules.push({
        ruleId: configMatch.record.ruleId,
        source: 'config',
        providerKey: configMatch.record.providerKey,
        pattern: configMatch.record.modelPattern,
        isFree: configMatch.record.isFree,
      });
    }
    if (builtinMatch) {
      shadowedRules.push({
        source: 'builtin',
        providerKey: GLOBAL_PROVIDER_KEY,
        pattern: builtinMatch.model,
        isFree: false,
      });
    }
    const r = overrideMatch.record;
    return {
      decision: {
        schemaVersion: 1,
        catalogRevision: snapshot.catalogRevision,
        builtinCatalogVersion: snapshot.builtinCatalogVersion,
        providerKey,
        resolvedModel: opts.model,
        resource: opts.resource,
        matchedRuleId: r.ruleId,
        matchedPattern: r.modelPattern,
        source: 'override',
        isPriced: true,
        isFree: r.isFree,
        ratesFemto: r.isFree ? ZERO_RATES_FEMTO : (r.ratesFemto ?? ZERO_RATES_FEMTO),
        ...(r.ratesPer1MUsd ? { ratesPer1MUsd: r.ratesPer1MUsd } : {}),
        providerCostPolicy: 'ignore',
      },
      matchKind: overrideMatch.matchKind,
      shadowedRules,
    };
  }

  // Tombstone suppresses config_seed for matching key and resolves to builtin.
  if (tombstoneMatch && builtinMatch) {
    return {
      decision: {
        schemaVersion: 1,
        catalogRevision: snapshot.catalogRevision,
        builtinCatalogVersion: snapshot.builtinCatalogVersion,
        providerKey,
        resolvedModel: opts.model,
        resource: opts.resource,
        matchedRuleId: tombstoneMatch.record.ruleId,
        matchedPattern: builtinMatch.model,
        source: 'builtin',
        isPriced: true,
        isFree: false,
        ratesFemto: builtinMatch.ratesFemto,
        ratesPer1MUsd: builtinMatch.ratesPer1MUsd,
        providerCostPolicy,
      },
      matchKind: builtinMatch.matchKind,
      ...(configMatch ? { suppressedConfigRuleId: configMatch.record.ruleId } : {}),
      shadowedRules,
    };
  }

  if (configMatch && !tombstoneMatch) {
    if (builtinMatch) {
      shadowedRules.push({
        source: 'builtin',
        providerKey: GLOBAL_PROVIDER_KEY,
        pattern: builtinMatch.model,
        isFree: false,
      });
    }
    const r = configMatch.record;
    return {
      decision: {
        schemaVersion: 1,
        catalogRevision: snapshot.catalogRevision,
        builtinCatalogVersion: snapshot.builtinCatalogVersion,
        providerKey,
        resolvedModel: opts.model,
        resource: opts.resource,
        matchedRuleId: r.ruleId,
        matchedPattern: r.modelPattern,
        source: 'config',
        isPriced: true,
        isFree: r.isFree,
        ratesFemto: r.isFree ? ZERO_RATES_FEMTO : (r.ratesFemto ?? ZERO_RATES_FEMTO),
        ...(r.ratesPer1MUsd ? { ratesPer1MUsd: r.ratesPer1MUsd } : {}),
        providerCostPolicy: 'ignore',
      },
      matchKind: configMatch.matchKind,
      shadowedRules,
    };
  }

  if (builtinMatch) {
    return {
      decision: {
        schemaVersion: 1,
        catalogRevision: snapshot.catalogRevision,
        builtinCatalogVersion: snapshot.builtinCatalogVersion,
        providerKey,
        resolvedModel: opts.model,
        resource: opts.resource,
        matchedPattern: builtinMatch.model,
        source: 'builtin',
        isPriced: true,
        isFree: false,
        ratesFemto: builtinMatch.ratesFemto,
        ratesPer1MUsd: builtinMatch.ratesPer1MUsd,
        providerCostPolicy,
      },
      matchKind: builtinMatch.matchKind,
      shadowedRules,
    };
  }

  if (opts.fallbackRatePer1MUsd) {
    const compiled = compileRatesPer1MUsd(opts.resource, {
      input: opts.fallbackRatePer1MUsd,
      ...(opts.resource === 'llm' ? { output: opts.fallbackRatePer1MUsd } : {}),
    });
    return {
      decision: {
        schemaVersion: 1,
        catalogRevision: snapshot.catalogRevision,
        builtinCatalogVersion: snapshot.builtinCatalogVersion,
        providerKey,
        resolvedModel: opts.model,
        resource: opts.resource,
        source: 'fallback_max',
        isPriced: true,
        isFree: compiled.isFree,
        ratesFemto: compiled.ratesFemto,
        ratesPer1MUsd: compiled.ratesPer1MUsd,
        providerCostPolicy,
      },
      shadowedRules,
    };
  }

  return {
    decision: {
      schemaVersion: 1,
      catalogRevision: snapshot.catalogRevision,
      builtinCatalogVersion: snapshot.builtinCatalogVersion,
      providerKey,
      resolvedModel: opts.model,
      resource: opts.resource,
      source: 'unknown',
      isPriced: false,
      isFree: false,
      ratesFemto: ZERO_RATES_FEMTO,
      providerCostPolicy,
    },
    shadowedRules,
  };
}

function canonicalizeProviderKeySafe(raw: string | undefined): string {
  if (!raw || !raw.trim()) {
    return GLOBAL_PROVIDER_KEY;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized.length > PROVIDER_KEY_MAX_LEN || !PROVIDER_KEY_RE.test(normalized)) {
    return GLOBAL_PROVIDER_KEY;
  }
  return normalized;
}

// ═══════════════════════════════════════════════════════════════════════════
// DURABLE CATALOG SERVICE
// ═══════════════════════════════════════════════════════════════════════════

export interface LegacyPricingConfigInput {
  llm?: Record<string, {
    input: number | string;
    output: number | string;
    cachedInput?: number | string;
    cacheWrite5m?: number | string;
    cacheWrite1h?: number | string;
    reasoningOutput?: number | string;
  }>;
  embeddings?: Record<string, { input: number | string }>;
}

export interface UpsertPricingRuleInput {
  resource: PricingResource;
  providerKey?: string;
  model?: string;
  pattern?: string;
  isFree?: boolean;
  ratesPer1MUsd?: SerializedPricingRatesPer1MUsd;
  note?: string;
  expectedRevision?: string;
  actorId: string;
}

export type DeletePricingMode = 'remove_override' | 'restore_builtin' | 'delete';

export interface DeletePricingRuleInput {
  resource: PricingResource;
  providerKey?: string;
  model?: string;
  pattern?: string;
  mode: DeletePricingMode;
  expectedRevision?: string;
  actorId: string;
}

export interface PricingImpactPreviewResult {
  catalogRevision: string;
  affectedModels: Array<{
    resource: PricingResource;
    providerKey: string;
    model: string;
    beforeSource: PricingSource;
    beforeIsFree: boolean;
    beforeInput?: string;
    beforeOutput?: string;
    afterSource: PricingSource;
    afterIsFree: boolean;
    afterInput?: string;
    afterOutput?: string;
  }>;
  affectedCount: number;
  becomesUnpricedCount: number;
  becomesFreeCount: number;
  becomesPaidCount: number;
}

export interface PricingCatalogViewEntry {
  resource: PricingResource;
  providerKey: string;
  modelPattern: string;
  isPattern: boolean;
  source: PricingSource;
  ruleId?: string;
  isFree: boolean;
  hasOverride: boolean;
  hasConfigSeed: boolean;
  hasBuiltin: boolean;
  hasTombstone: boolean;
  ratesPer1MUsd?: SerializedPricingRatesPer1MUsd;
  ratesFemto: SerializedPricingRatesFemto;
  sampleCostUsd: string;
  note?: string;
  updatedBy?: string;
  updatedAtMs?: number;
}

export interface PricingCatalogServiceOptions {
  docs: IDocumentDatabase;
  installationId: string;
  cacheTtlMs?: number;
  now?: () => number;
}

function fingerprintConfigRates(
  resource: PricingResource,
  providerKey: string,
  modelPattern: string,
  rates: SerializedPricingRatesPer1MUsd,
): string {
  return createHash('sha256')
    .update(JSON.stringify({ resource, providerKey, modelPattern, rates }))
    .digest('hex')
    .slice(0, 24);
}

export class PricingCatalogService {
  private readonly docs: IDocumentDatabase;
  private readonly installationId: string;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private snapshot: CompiledPricingSnapshot | null = null;
  private inFlightRefresh: Promise<CompiledPricingSnapshot> | null = null;
  private ensuredCollections = false;
  private seededFingerprint: string | null = null;

  constructor(opts: PricingCatalogServiceOptions) {
    this.docs = opts.docs;
    this.installationId = opts.installationId;
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_PRICING_CACHE_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  getInstallationId(): string {
    return this.installationId;
  }

  async ensureCollections(): Promise<void> {
    if (this.ensuredCollections) {
      return;
    }
    await this.docs.ensureCollection(QUOTA_COLLECTIONS.policyRevisions, {
      indexes: [{ path: 'revisionKey', unique: true }],
    });
    await this.docs.ensureCollection(QUOTA_COLLECTIONS.pricingCatalog, {
      indexes: [
        { path: ['installationId', 'canonicalKey', 'kind'], unique: true },
        { path: ['installationId', 'resource'] },
      ],
    });
    await this.docs.ensureCollection(QUOTA_COLLECTIONS.unpricedObservations, {
      indexes: [
        { path: ['installationId', 'tenantId', 'canonicalKey'], unique: true },
        { path: ['installationId', 'tenantId', 'lastSeenAtMs'] },
      ],
    });
    this.ensuredCollections = true;
  }

  private async ensureRevisionInTx(tx: IDocumentTransaction): Promise<number> {
    const revKey = pricingRevisionKey(this.installationId);
    const existing = await tx.find<QuotaPolicyRevisionRecord>(
      QUOTA_COLLECTIONS.policyRevisions,
      { revisionKey: revKey },
    );
    if (existing[0]) {
      return existing[0].policyRevision;
    }
    const created = await tx.insertOne<QuotaPolicyRevisionRecord>(
      QUOTA_COLLECTIONS.policyRevisions,
      {
        revisionKey: revKey,
        policyRevision: 1,
        updatedAtMs: this.now(),
      },
    );
    return created.policyRevision;
  }

  private async bumpRevisionInTx(tx: IDocumentTransaction): Promise<number> {
    const revKey = pricingRevisionKey(this.installationId);
    const existing = await tx.find<QuotaPolicyRevisionRecord>(
      QUOTA_COLLECTIONS.policyRevisions,
      { revisionKey: revKey },
    );
    const nowMs = this.now();
    if (!existing[0]) {
      const created = await tx.insertOne<QuotaPolicyRevisionRecord>(
        QUOTA_COLLECTIONS.policyRevisions,
        {
          revisionKey: revKey,
          policyRevision: 2,
          updatedAtMs: nowMs,
        },
      );
      return created.policyRevision;
    }
    const next = existing[0].policyRevision + 1;
    await tx.updateById<QuotaPolicyRevisionRecord>(
      QUOTA_COLLECTIONS.policyRevisions,
      existing[0].id,
      {
        $set: {
          policyRevision: next,
          updatedAtMs: nowMs,
        },
      },
    );
    return next;
  }

  /**
   * Idempotently seed `config_seed` entries from `platform.core.pricing`
   * (or legacy fallback `platform.pricing`) without overwriting operator
   * `override` or `restore_builtin_tombstone` records.
   */
  async seedFromConfig(config: LegacyPricingConfigInput | undefined): Promise<void> {
    if (!config) {
      return;
    }
    const fingerprint = createHash('sha256').update(JSON.stringify(config)).digest('hex');
    if (this.seededFingerprint === fingerprint) {
      return;
    }
    await this.ensureCollections();
    const entries: Array<{
      resource: PricingResource;
      providerKey: string;
      modelPattern: string;
      isPattern: boolean;
      rates: SerializedPricingRatesPer1MUsd;
    }> = [];

    const collect = (
      resource: PricingResource,
      table: LegacyPricingConfigInput['llm'] | LegacyPricingConfigInput['embeddings'],
    ) => {
      if (!table) {
        return;
      }
      for (const [rawModel, rawRates] of Object.entries(table)) {
        try {
          const modelInfo = validateModelOrPattern(rawModel, { allowPattern: false });
          const rawLlm = rawRates as {
            input: number | string;
            output?: number | string;
            cachedInput?: number | string;
            cacheWrite5m?: number | string;
            cacheWrite1h?: number | string;
            reasoningOutput?: number | string;
          };
          const rates: SerializedPricingRatesPer1MUsd =
            resource === 'embeddings'
              ? { input: String(rawRates.input) }
              : {
                  input: String(rawLlm.input),
                  output: String(rawLlm.output ?? ''),
                  ...(rawLlm.cachedInput !== undefined
                    ? { cachedInput: String(rawLlm.cachedInput) }
                    : {}),
                  ...(rawLlm.cacheWrite5m !== undefined
                    ? { cacheWrite5m: String(rawLlm.cacheWrite5m) }
                    : {}),
                  ...(rawLlm.cacheWrite1h !== undefined
                    ? { cacheWrite1h: String(rawLlm.cacheWrite1h) }
                    : {}),
                  ...(rawLlm.reasoningOutput !== undefined
                    ? { reasoningOutput: String(rawLlm.reasoningOutput) }
                    : {}),
                };
          compileRatesPer1MUsd(resource, rates);
          entries.push({
            resource,
            providerKey: GLOBAL_PROVIDER_KEY,
            modelPattern: modelInfo.normalized,
            isPattern: modelInfo.isPattern,
            rates,
          });
        } catch {
          // Ignore malformed legacy config entries during bootstrap seed; strict writes reject them.
        }
      }
    };

    collect('llm', config.llm);
    collect('embeddings', config.embeddings);

    let changed = false;
    await this.docs.transaction(async (tx) => {
      await this.ensureRevisionInTx(tx);
      const existingRows = await tx.find<QuotaPricingCatalogRecord>(
        QUOTA_COLLECTIONS.pricingCatalog,
        { installationId: this.installationId },
      );
      const existingSeeds = new Map<string, QuotaPricingCatalogRecord>();
      for (const row of existingRows) {
        if (row.kind === 'config_seed') {
          existingSeeds.set(row.canonicalKey, row);
        }
      }

      const nowMs = this.now();
      for (const entry of entries) {
        const canonicalKey = buildCanonicalPricingKey(
          entry.resource,
          entry.providerKey,
          entry.modelPattern,
        );
        const compiled = compileRatesPer1MUsd(entry.resource, entry.rates);
        const fp = fingerprintConfigRates(
          entry.resource,
          entry.providerKey,
          entry.modelPattern,
          compiled.ratesPer1MUsd,
        );
        const current = existingSeeds.get(canonicalKey);
        if (!current) {
          await tx.insertOne<QuotaPricingCatalogRecord>(QUOTA_COLLECTIONS.pricingCatalog, {
            ruleId: randomUUID(),
            installationId: this.installationId,
            resource: entry.resource,
            providerKey: entry.providerKey,
            modelPattern: entry.modelPattern,
            canonicalKey,
            isPattern: entry.isPattern,
            kind: 'config_seed',
            isFree: compiled.isFree,
            ratesPer1MUsd: compiled.ratesPer1MUsd,
            ratesFemto: compiled.ratesFemto,
            seedFingerprint: fp,
            updatedBy: 'system:config-seed',
            updatedAtMs: nowMs,
            revision: 1,
          });
          changed = true;
        } else if (current.seedFingerprint !== fp) {
          await tx.updateById<QuotaPricingCatalogRecord>(
            QUOTA_COLLECTIONS.pricingCatalog,
            current.id,
            {
              $set: {
                isFree: compiled.isFree,
                ratesPer1MUsd: compiled.ratesPer1MUsd,
                ratesFemto: compiled.ratesFemto,
                seedFingerprint: fp,
                updatedAtMs: nowMs,
                revision: current.revision + 1,
              },
            },
          );
          changed = true;
        }
      }

      if (changed) {
        await this.bumpRevisionInTx(tx);
      }
    });

    this.seededFingerprint = fingerprint;
    if (changed) {
      await this.getSnapshot({ forceRefresh: true });
    }
  }

  /**
   * Read the compiled immutable snapshot. Uses a `1000ms` TTL cache guarded
   * against older async refreshes overwriting newer revisions.
   */
  async getSnapshot(opts: { forceRefresh?: boolean } = {}): Promise<CompiledPricingSnapshot> {
    const nowMs = this.now();
    if (
      !opts.forceRefresh &&
      this.snapshot &&
      nowMs - this.snapshot.fetchedAtMs < this.cacheTtlMs
    ) {
      return this.snapshot;
    }
    if (this.inFlightRefresh && !opts.forceRefresh) {
      return this.inFlightRefresh;
    }

    const refresh = (async () => {
      await this.ensureCollections();
      const loaded = await this.docs.transaction(async (tx) => {
        const rev = await this.ensureRevisionInTx(tx);
        const rules = await tx.find<QuotaPricingCatalogRecord>(
          QUOTA_COLLECTIONS.pricingCatalog,
          { installationId: this.installationId },
        );
        return { rev: String(rev), rules };
      });
      const compiled = compilePricingSnapshot(
        this.installationId,
        loaded.rev,
        loaded.rules,
        this.now(),
      );
      // Monotonic guard: never let an older async refresh replace a newer snapshot.
      if (
        !this.snapshot ||
        BigInt(compiled.catalogRevision) >= BigInt(this.snapshot.catalogRevision)
      ) {
        this.snapshot = compiled;
      }
      return this.snapshot;
    })();

    this.inFlightRefresh = refresh;
    try {
      return await refresh;
    } finally {
      if (this.inFlightRefresh === refresh) {
        this.inFlightRefresh = null;
      }
    }
  }

  invalidateCache(): void {
    this.snapshot = null;
  }

  async resolve(opts: ResolvePricingOptions & { forceRefresh?: boolean }): Promise<PricingDecision> {
    const snapshot = await this.getSnapshot({ forceRefresh: opts.forceRefresh });
    return resolvePricingFromSnapshot(snapshot, opts).decision;
  }

  async explain(opts: ResolvePricingOptions): Promise<ExplainPricingResult> {
    const snapshot = await this.getSnapshot({ forceRefresh: true });
    return resolvePricingFromSnapshot(snapshot, opts);
  }

  async upsertRule(input: UpsertPricingRuleInput): Promise<{
    catalogRevision: string;
    rule: QuotaPricingCatalogRecord;
    before: QuotaPricingCatalogRecord | null;
  }> {
    await this.ensureCollections();
    if (input.resource !== 'llm' && input.resource !== 'embeddings') {
      throwInvalidPricingRate('resource', String(input.resource ?? ''), 'Expected llm or embeddings.');
    }
    if (input.providerKey !== undefined && typeof input.providerKey !== 'string') {
      throwInvalidPricingRate('providerKey', String(input.providerKey), 'Expected a string.');
    }
    if (input.model !== undefined && typeof input.model !== 'string') {
      throwInvalidPricingRate('model', String(input.model), 'Expected a string.');
    }
    if (input.pattern !== undefined && typeof input.pattern !== 'string') {
      throwInvalidPricingRate('pattern', String(input.pattern), 'Expected a string.');
    }
    if (input.note !== undefined && typeof input.note !== 'string') {
      throwInvalidPricingRate('note', String(input.note), 'Expected a string.');
    }
    if (input.isFree !== undefined && typeof input.isFree !== 'boolean') {
      throwInvalidPricingRate('isFree', String(input.isFree), 'Expected a boolean.');
    }
    if (input.ratesPer1MUsd !== undefined && (input.ratesPer1MUsd === null || typeof input.ratesPer1MUsd !== 'object' || Array.isArray(input.ratesPer1MUsd))) {
      throwInvalidPricingRate('ratesPer1MUsd', String(input.ratesPer1MUsd), 'Expected an object of USD rate strings.');
    }
    if (input.ratesPer1MUsd) {
      for (const [k, v] of Object.entries(input.ratesPer1MUsd)) {
        if (v !== undefined && typeof v !== 'string') {
          throwInvalidPricingRate(`ratesPer1MUsd.${k}`, String(v), 'Expected a decimal USD string.');
        }
      }
    }
    const providerKey = canonicalizeProviderKey(input.providerKey);
    const hasModel = input.model !== undefined && input.model.trim() !== '';
    const hasPattern = input.pattern !== undefined && input.pattern.trim() !== '';
    if (hasModel === hasPattern) {
      throwInvalidPricingRate(
        'model',
        '',
        'Provide exactly one of model (exact) or pattern (prefix*).',
      );
    }
    const targetInfo = hasModel
      ? validateModelOrPattern(input.model!, { allowPattern: false })
      : validateModelOrPattern(input.pattern!, { allowPattern: true });

    const isFree = input.isFree === true;
    let compiledRates:
      | {
          ratesPer1MUsd: SerializedPricingRatesPer1MUsd;
          ratesFemto: SerializedPricingRatesFemto;
          isFree: boolean;
        }
      | undefined;

    if (isFree) {
      if (
        input.ratesPer1MUsd &&
        Object.values(input.ratesPer1MUsd).some((v) => v !== undefined && v !== '')
      ) {
        throwInvalidPricingRate(
          'isFree',
          'true',
          'Free tariffs must not include numeric rate values.',
        );
      }
    } else {
      if (!input.ratesPer1MUsd) {
        throwInvalidPricingRate(
          'ratesPer1MUsd',
          '',
          'Numeric USD rates per 1M tokens are required for paid tariffs.',
        );
      }
      compiledRates = compileRatesPer1MUsd(input.resource, input.ratesPer1MUsd);
    }

    const canonicalKey = buildCanonicalPricingKey(
      input.resource,
      providerKey,
      targetInfo.normalized,
    );

    const result = await this.docs.transaction(async (tx) => {
      const currentRev = String(await this.ensureRevisionInTx(tx));
      if (input.expectedRevision !== undefined && input.expectedRevision !== currentRev) {
        throwPricingPreconditionFailed(input.expectedRevision, currentRev);
      }

      const existingRows = await tx.find<QuotaPricingCatalogRecord>(
        QUOTA_COLLECTIONS.pricingCatalog,
        { installationId: this.installationId, canonicalKey },
      );
      const existingOverride = existingRows.find((r) => r.kind === 'override') ?? null;
      const existingTombstone = existingRows.find((r) => r.kind === 'restore_builtin_tombstone');
      if (existingTombstone) {
        await tx.deleteById(QUOTA_COLLECTIONS.pricingCatalog, existingTombstone.id);
      }

      const nowMs = this.now();
      let saved: QuotaPricingCatalogRecord;
      if (existingOverride) {
        const updated = await tx.updateById<QuotaPricingCatalogRecord>(
          QUOTA_COLLECTIONS.pricingCatalog,
          existingOverride.id,
          {
            $set: {
              isFree: isFree || (compiledRates?.isFree ?? false),
              ...(compiledRates
                ? {
                    ratesPer1MUsd: compiledRates.ratesPer1MUsd,
                    ratesFemto: compiledRates.ratesFemto,
                  }
                : {
                    ratesPer1MUsd: undefined,
                    ratesFemto: ZERO_RATES_FEMTO,
                  }),
              ...(input.note !== undefined ? { note: input.note.trim() || undefined } : {}),
              updatedBy: input.actorId,
              updatedAtMs: nowMs,
              revision: existingOverride.revision + 1,
            },
          },
        );
        if (!updated) {
          throw new Error(`Failed to update pricing rule ${existingOverride.ruleId}`);
        }
        saved = updated;
      } else {
        saved = await tx.insertOne<QuotaPricingCatalogRecord>(QUOTA_COLLECTIONS.pricingCatalog, {
          ruleId: randomUUID(),
          installationId: this.installationId,
          resource: input.resource,
          providerKey,
          modelPattern: targetInfo.normalized,
          canonicalKey,
          isPattern: targetInfo.isPattern,
          kind: 'override',
          isFree: isFree || (compiledRates?.isFree ?? false),
          ...(compiledRates
            ? {
                ratesPer1MUsd: compiledRates.ratesPer1MUsd,
                ratesFemto: compiledRates.ratesFemto,
              }
            : {
                ratesFemto: ZERO_RATES_FEMTO,
              }),
          ...(input.note !== undefined && input.note.trim() ? { note: input.note.trim() } : {}),
          updatedBy: input.actorId,
          updatedAtMs: nowMs,
          revision: 1,
        });
      }

      const nextRev = String(await this.bumpRevisionInTx(tx));
      return { catalogRevision: nextRev, rule: saved, before: existingOverride };
    });

    await this.getSnapshot({ forceRefresh: true });
    return result;
  }

  async deleteOrResetRule(input: DeletePricingRuleInput): Promise<{
    catalogRevision: string;
    removed: QuotaPricingCatalogRecord | null;
    effectiveAfter: PricingDecision;
  }> {
    await this.ensureCollections();
    if (input.resource !== 'llm' && input.resource !== 'embeddings') {
      throwInvalidPricingRate('resource', String(input.resource ?? ''), 'Expected llm or embeddings.');
    }
    if (input.providerKey !== undefined && typeof input.providerKey !== 'string') {
      throwInvalidPricingRate('providerKey', String(input.providerKey), 'Expected a string.');
    }
    if (input.model !== undefined && typeof input.model !== 'string') {
      throwInvalidPricingRate('model', String(input.model), 'Expected a string.');
    }
    if (input.pattern !== undefined && typeof input.pattern !== 'string') {
      throwInvalidPricingRate('pattern', String(input.pattern), 'Expected a string.');
    }
    if (input.mode !== 'remove_override' && input.mode !== 'restore_builtin') {
      throwInvalidPricingRate('mode', String(input.mode ?? ''), 'Expected remove_override or restore_builtin.');
    }
    const providerKey = canonicalizeProviderKey(input.providerKey);
    const hasModel = input.model !== undefined && input.model.trim() !== '';
    const hasPattern = input.pattern !== undefined && input.pattern.trim() !== '';
    if (hasModel === hasPattern) {
      throwInvalidPricingRate('model', '', 'Provide exactly one of model or pattern.');
    }
    const targetInfo = hasModel
      ? validateModelOrPattern(input.model!, { allowPattern: false })
      : validateModelOrPattern(input.pattern!, { allowPattern: true });
    const canonicalKey = buildCanonicalPricingKey(
      input.resource,
      providerKey,
      targetInfo.normalized,
    );

    const result = await this.docs.transaction(async (tx) => {
      const currentRev = String(await this.ensureRevisionInTx(tx));
      if (input.expectedRevision !== undefined && input.expectedRevision !== currentRev) {
        throwPricingPreconditionFailed(input.expectedRevision, currentRev);
      }

      const rows = await tx.find<QuotaPricingCatalogRecord>(
        QUOTA_COLLECTIONS.pricingCatalog,
        { installationId: this.installationId, canonicalKey },
      );
      const override = rows.find((r) => r.kind === 'override') ?? null;
      const tombstone = rows.find((r) => r.kind === 'restore_builtin_tombstone') ?? null;
      const hasSeed = rows.some((r) => r.kind === 'config_seed');

      if (override) {
        await tx.deleteById(QUOTA_COLLECTIONS.pricingCatalog, override.id);
      }

      if (input.mode === 'restore_builtin') {
        if (!tombstone && hasSeed) {
          await tx.insertOne<QuotaPricingCatalogRecord>(QUOTA_COLLECTIONS.pricingCatalog, {
            ruleId: randomUUID(),
            installationId: this.installationId,
            resource: input.resource,
            providerKey,
            modelPattern: targetInfo.normalized,
            canonicalKey,
            isPattern: targetInfo.isPattern,
            kind: 'restore_builtin_tombstone',
            isFree: false,
            updatedBy: input.actorId,
            updatedAtMs: this.now(),
            revision: 1,
          });
        }
      } else if (tombstone) {
        await tx.deleteById(QUOTA_COLLECTIONS.pricingCatalog, tombstone.id);
      }

      const nextRev = String(await this.bumpRevisionInTx(tx));
      return { catalogRevision: nextRev, removed: override };
    });

    const snapshot = await this.getSnapshot({ forceRefresh: true });
    const effectiveAfter = resolvePricingFromSnapshot(snapshot, {
      resource: input.resource,
      providerKey,
      model: targetInfo.isPattern ? targetInfo.prefix : targetInfo.normalized,
    }).decision;

    return { ...result, effectiveAfter };
  }

  async resetAllOverrides(input: {
    expectedRevision?: string;
    actorId: string;
  }): Promise<{ catalogRevision: string; removedCount: number }> {
    await this.ensureCollections();
    const res = await this.docs.transaction(async (tx) => {
      const currentRev = String(await this.ensureRevisionInTx(tx));
      if (input.expectedRevision !== undefined && input.expectedRevision !== currentRev) {
        throwPricingPreconditionFailed(input.expectedRevision, currentRev);
      }
      const rows = await tx.find<QuotaPricingCatalogRecord>(
        QUOTA_COLLECTIONS.pricingCatalog,
        { installationId: this.installationId },
      );
      let removedCount = 0;
      for (const row of rows) {
        if (row.kind === 'override' || row.kind === 'restore_builtin_tombstone') {
          await tx.deleteById(QUOTA_COLLECTIONS.pricingCatalog, row.id);
          removedCount++;
        }
      }
      const nextRev = String(await this.bumpRevisionInTx(tx));
      return { catalogRevision: nextRev, removedCount };
    });
    await this.getSnapshot({ forceRefresh: true });
    return res;
  }

  /**
   * Compute server-side impact preview for an upsert, delete, or reset-all
   * mutation against all known builtin, configured, and custom models.
   */
  async previewImpact(input: {
    operation: 'upsert' | 'delete' | 'reset_all';
    resource?: PricingResource;
    providerKey?: string;
    model?: string;
    pattern?: string;
    isFree?: boolean;
    ratesPer1MUsd?: SerializedPricingRatesPer1MUsd;
    mode?: DeletePricingMode;
  }): Promise<PricingImpactPreviewResult> {
    const current = await this.getSnapshot({ forceRefresh: true });
    const simulatedRules = [...current.rules];

    if (input.operation === 'reset_all') {
      for (let i = simulatedRules.length - 1; i >= 0; i--) {
        if (
          simulatedRules[i]!.kind === 'override' ||
          simulatedRules[i]!.kind === 'restore_builtin_tombstone'
        ) {
          simulatedRules.splice(i, 1);
        }
      }
    } else if (input.resource) {
      const providerKey = canonicalizeProviderKey(input.providerKey);
      const targetRaw = input.model ?? input.pattern ?? '';
      const targetInfo = input.model
        ? validateModelOrPattern(targetRaw, { allowPattern: false })
        : validateModelOrPattern(targetRaw, { allowPattern: true });
      const canonicalKey = buildCanonicalPricingKey(
        input.resource,
        providerKey,
        targetInfo.normalized,
      );

      for (let i = simulatedRules.length - 1; i >= 0; i--) {
        if (
          simulatedRules[i]!.canonicalKey === canonicalKey &&
          (simulatedRules[i]!.kind === 'override' ||
            simulatedRules[i]!.kind === 'restore_builtin_tombstone')
        ) {
          simulatedRules.splice(i, 1);
        }
      }

      if (input.operation === 'upsert') {
        const compiled = input.isFree
          ? { isFree: true, ratesFemto: ZERO_RATES_FEMTO, ratesPer1MUsd: undefined }
          : input.ratesPer1MUsd
            ? compileRatesPer1MUsd(input.resource, input.ratesPer1MUsd)
            : { isFree: false, ratesFemto: ZERO_RATES_FEMTO, ratesPer1MUsd: undefined };
        const nowMs = this.now();
        simulatedRules.push({
          id: 'preview',
          createdAt: nowMs,
          updatedAt: nowMs,
          ruleId: 'preview',
          installationId: this.installationId,
          resource: input.resource,
          providerKey,
          modelPattern: targetInfo.normalized,
          canonicalKey,
          isPattern: targetInfo.isPattern,
          kind: 'override',
          isFree: compiled.isFree,
          ...(compiled.ratesPer1MUsd ? { ratesPer1MUsd: compiled.ratesPer1MUsd } : {}),
          ratesFemto: compiled.ratesFemto,
          updatedBy: 'preview',
          updatedAtMs: this.now(),
          revision: 1,
        });
      } else if (input.mode === 'restore_builtin') {
        const nowMs = this.now();
        simulatedRules.push({
          id: 'preview-tombstone',
          createdAt: nowMs,
          updatedAt: nowMs,
          ruleId: 'preview-tombstone',
          installationId: this.installationId,
          resource: input.resource,
          providerKey,
          modelPattern: targetInfo.normalized,
          canonicalKey,
          isPattern: targetInfo.isPattern,
          kind: 'restore_builtin_tombstone',
          isFree: false,
          updatedBy: 'preview',
          updatedAtMs: this.now(),
          revision: 1,
        });
      }
    }

    const simulated = compilePricingSnapshot(
      this.installationId,
      current.catalogRevision,
      simulatedRules,
      this.now(),
    );

    const candidates = new Map<string, { resource: PricingResource; providerKey: string; model: string }>();
    for (const model of current.builtin.llm.keys()) {
      candidates.set(`llm::*::${model}`, { resource: 'llm', providerKey: GLOBAL_PROVIDER_KEY, model });
    }
    for (const model of current.builtin.embeddings.keys()) {
      candidates.set(`embeddings::*::${model}`, { resource: 'embeddings', providerKey: GLOBAL_PROVIDER_KEY, model });
    }
    for (const rule of current.rules) {
      if (!rule.isPattern) {
        candidates.set(rule.canonicalKey, {
          resource: rule.resource,
          providerKey: rule.providerKey,
          model: rule.modelPattern,
        });
      }
    }
    if (input.resource && input.model) {
      const pk = canonicalizeProviderKeySafe(input.providerKey);
      const m = input.model.trim().toLowerCase();
      candidates.set(buildCanonicalPricingKey(input.resource, pk, m), {
        resource: input.resource,
        providerKey: pk,
        model: m,
      });
    }

    const affectedModels: PricingImpactPreviewResult['affectedModels'] = [];
    let becomesUnpricedCount = 0;
    let becomesFreeCount = 0;
    let becomesPaidCount = 0;

    for (const c of candidates.values()) {
      const before = resolvePricingFromSnapshot(current, c).decision;
      const after = resolvePricingFromSnapshot(simulated, c).decision;
      const changed =
        before.source !== after.source ||
        before.isPriced !== after.isPriced ||
        before.isFree !== after.isFree ||
        before.ratesFemto.uncachedInputFemtoPerToken !== after.ratesFemto.uncachedInputFemtoPerToken ||
        before.ratesFemto.visibleOutputFemtoPerToken !== after.ratesFemto.visibleOutputFemtoPerToken ||
        before.ratesFemto.cacheReadFemtoPerToken !== after.ratesFemto.cacheReadFemtoPerToken;
      if (!changed) {
        continue;
      }
      if (before.isPriced && !after.isPriced) {
        becomesUnpricedCount++;
      } else if (!before.isFree && after.isFree) {
        becomesFreeCount++;
      } else if ((!before.isPriced || before.isFree) && after.isPriced && !after.isFree) {
        becomesPaidCount++;
      }
      affectedModels.push({
        resource: c.resource,
        providerKey: c.providerKey,
        model: c.model,
        beforeSource: before.source,
        beforeIsFree: before.isFree,
        ...(before.ratesPer1MUsd?.input !== undefined ? { beforeInput: before.ratesPer1MUsd.input } : {}),
        ...(before.ratesPer1MUsd?.output !== undefined ? { beforeOutput: before.ratesPer1MUsd.output } : {}),
        afterSource: after.source,
        afterIsFree: after.isFree,
        ...(after.ratesPer1MUsd?.input !== undefined ? { afterInput: after.ratesPer1MUsd.input } : {}),
        ...(after.ratesPer1MUsd?.output !== undefined ? { afterOutput: after.ratesPer1MUsd.output } : {}),
      });
    }

    return {
      catalogRevision: current.catalogRevision,
      affectedModels,
      affectedCount: affectedModels.length,
      becomesUnpricedCount,
      becomesFreeCount,
      becomesPaidCount,
    };
  }

  /**
   * Build the merged catalog table view (override + config_seed + builtin) for
   * Studio & CLI listing.
   */
  async listEntries(): Promise<{
    catalogRevision: string;
    builtinCatalogVersion: string;
    entries: PricingCatalogViewEntry[];
  }> {
    const snapshot = await this.getSnapshot({ forceRefresh: true });
    const byKey = new Map<string, {
      resource: PricingResource;
      providerKey: string;
      modelPattern: string;
      isPattern: boolean;
      override?: QuotaPricingCatalogRecord;
      configSeed?: QuotaPricingCatalogRecord;
      tombstone?: QuotaPricingCatalogRecord;
      builtin?: { ratesPer1MUsd: SerializedPricingRatesPer1MUsd; ratesFemto: SerializedPricingRatesFemto };
    }>();

    const ensure = (
      resource: PricingResource,
      providerKey: string,
      modelPattern: string,
      isPattern: boolean,
    ) => {
      const key = buildCanonicalPricingKey(resource, providerKey, modelPattern);
      let entry = byKey.get(key);
      if (!entry) {
        entry = { resource, providerKey, modelPattern, isPattern };
        byKey.set(key, entry);
      }
      return entry;
    };

    for (const [model, builtin] of snapshot.builtin.llm.entries()) {
      ensure('llm', GLOBAL_PROVIDER_KEY, model, false).builtin = builtin;
    }
    for (const [model, builtin] of snapshot.builtin.embeddings.entries()) {
      ensure('embeddings', GLOBAL_PROVIDER_KEY, model, false).builtin = builtin;
    }
    for (const rule of snapshot.rules) {
      const entry = ensure(rule.resource, rule.providerKey, rule.modelPattern, rule.isPattern);
      if (rule.kind === 'override') {
        entry.override = rule;
      } else if (rule.kind === 'config_seed') {
        entry.configSeed = rule;
      } else if (rule.kind === 'restore_builtin_tombstone') {
        entry.tombstone = rule;
      }
    }

    const entries: PricingCatalogViewEntry[] = [];
    for (const item of byKey.values()) {
      // Skip bare tombstones without any seed or builtin
      if (!item.override && !item.configSeed && !item.builtin) {
        continue;
      }
      const effectiveSource: PricingSource = item.override
        ? 'override'
        : item.tombstone && item.builtin
          ? 'builtin'
          : item.configSeed
            ? 'config'
            : 'builtin';
      const activeRule =
        effectiveSource === 'override'
          ? item.override
          : effectiveSource === 'config'
            ? item.configSeed
            : undefined;
      const isFree = activeRule ? activeRule.isFree : false;
      const ratesFemto = activeRule
        ? (isFree ? ZERO_RATES_FEMTO : (activeRule.ratesFemto ?? ZERO_RATES_FEMTO))
        : (item.builtin?.ratesFemto ?? ZERO_RATES_FEMTO);
      const ratesPer1MUsd = activeRule
        ? (isFree ? undefined : activeRule.ratesPer1MUsd)
        : item.builtin?.ratesPer1MUsd;

      entries.push({
        resource: item.resource,
        providerKey: item.providerKey,
        modelPattern: item.modelPattern,
        isPattern: item.isPattern,
        source: effectiveSource,
        ...(activeRule?.ruleId ? { ruleId: activeRule.ruleId } : {}),
        isFree,
        hasOverride: Boolean(item.override),
        hasConfigSeed: Boolean(item.configSeed),
        hasBuiltin: Boolean(item.builtin),
        hasTombstone: Boolean(item.tombstone),
        ...(ratesPer1MUsd ? { ratesPer1MUsd } : {}),
        ratesFemto,
        sampleCostUsd: formatFemtoUsdExact(computeSampleCostPreviewFemto(item.resource, ratesFemto)),
        ...(activeRule?.note ? { note: activeRule.note } : {}),
        ...(activeRule?.updatedBy ? { updatedBy: activeRule.updatedBy } : {}),
        ...(activeRule?.updatedAtMs ? { updatedAtMs: activeRule.updatedAtMs } : {}),
      });
    }

    entries.sort((a, b) => {
      if (a.resource !== b.resource) {
        return a.resource.localeCompare(b.resource);
      }
      const rank = (e: PricingCatalogViewEntry) =>
        e.source === 'override' ? 0 : e.source === 'config' ? 1 : 2;
      if (rank(a) !== rank(b)) {
        return rank(a) - rank(b);
      }
      const m = a.modelPattern.localeCompare(b.modelPattern);
      return m !== 0 ? m : a.providerKey.localeCompare(b.providerKey);
    });

    return {
      catalogRevision: snapshot.catalogRevision,
      builtinCatalogVersion: snapshot.builtinCatalogVersion,
      entries,
    };
  }

  /**
   * Record a bounded, tenant-scoped observation when an unpriced model is
   * denied, warn-allowed, or fallback-priced.
   */
  async recordUnpricedObservation(input: {
    tenantId: string;
    resource: PricingResource;
    providerKey?: string;
    model: string;
    outcome: UnpricedObservationOutcome;
  }): Promise<void> {
    if (!input.model.trim()) {
      return;
    }
    await this.ensureCollections();
    const providerKey = canonicalizeProviderKeySafe(input.providerKey);
    const normalizedModel = input.model.trim().toLowerCase().slice(0, MODEL_PATTERN_MAX_LEN);
    const canonicalKey = buildCanonicalPricingKey(input.resource, providerKey, normalizedModel);
    const nowMs = this.now();

    await this.docs.transaction(async (tx) => {
      const existing = await tx.find<QuotaUnpricedObservationRecord>(
        QUOTA_COLLECTIONS.unpricedObservations,
        {
          installationId: this.installationId,
          tenantId: input.tenantId,
          canonicalKey,
        },
      );
      if (existing[0]) {
        await tx.updateById<QuotaUnpricedObservationRecord>(
          QUOTA_COLLECTIONS.unpricedObservations,
          existing[0].id,
          {
            $set: {
              outcome: input.outcome,
              count: existing[0].count + 1,
              lastSeenAtMs: nowMs,
            },
          },
        );
        return;
      }

      const tenantRows = await tx.find<QuotaUnpricedObservationRecord>(
        QUOTA_COLLECTIONS.unpricedObservations,
        { installationId: this.installationId, tenantId: input.tenantId },
        { sort: { lastSeenAtMs: 1 } },
      );
      if (tenantRows.length >= MAX_UNPRICED_OBSERVATIONS_PER_TENANT) {
        await tx.deleteById(QUOTA_COLLECTIONS.unpricedObservations, tenantRows[0]!.id);
      }

      await tx.insertOne<QuotaUnpricedObservationRecord>(
        QUOTA_COLLECTIONS.unpricedObservations,
        {
          observationId: randomUUID(),
          installationId: this.installationId,
          tenantId: input.tenantId,
          resource: input.resource,
          providerKey,
          model: normalizedModel,
          canonicalKey,
          outcome: input.outcome,
          count: 1,
          firstSeenAtMs: nowMs,
          lastSeenAtMs: nowMs,
        },
      );
    });
  }

  /**
   * List unresolved unpriced observations strictly scoped to `tenantId`.
   * Re-evaluates every row against the current compiled snapshot so newly
   * configured tariffs immediately disappear without rewriting historical receipts.
   */
  async listUnpricedObservations(tenantId: string): Promise<QuotaUnpricedObservationRecord[]> {
    await this.ensureCollections();
    const snapshot = await this.getSnapshot();
    const rows = await this.docs.find<QuotaUnpricedObservationRecord>(
      QUOTA_COLLECTIONS.unpricedObservations,
      { installationId: this.installationId, tenantId },
      { sort: { lastSeenAtMs: -1 }, limit: MAX_UNPRICED_OBSERVATIONS_PER_TENANT },
    );
    return rows.filter((row) => {
      const resolved = resolvePricingFromSnapshot(snapshot, {
        resource: row.resource,
        providerKey: row.providerKey,
        model: row.model,
      });
      return !resolved.decision.isPriced;
    });
  }
}
