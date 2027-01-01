/**
 * @module @kb-labs/core-platform/quotas/femto-math
 *
 * Exact `bigint` `femto_usd` arithmetic for ADR-0076 (Rev 10).
 * Scale: 1 USD = 10^9 nano_usd = 10^15 femto_usd (1 nano_usd = 1_000_000 femto_usd).
 * Zero floating-point multiplication is permitted in financial paths.
 */

import { createErrorEnvelope } from '../error-envelope/catalog.js';
import { ErrorEnvelopeError } from '../error-envelope/types.js';

export const NANO_PER_USD = 1_000_000_000n;
export const FEMTO_PER_NANO = 1_000_000n;
export const FEMTO_PER_USD = 1_000_000_000_000_000n;
export const MAX_FEMTO_USD = 10n ** 24n;

const TOKENS_PER_MILLION = 1_000_000n;
const BASE10_UNSIGNED_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const BASE10_INTEGER_RE = /^-?\d+$/;

export interface ParseDecimalOptions {
  maxFractionalDigits: 9 | 15;
  allowZero?: boolean;
}

function normalizeDecimalInput(input: string | number): string {
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) {
      throw new RangeError(`Invalid non-finite decimal amount: ${String(input)}`);
    }
    if (input < 0) {
      throw new RangeError(`Negative decimal amount is not allowed: ${String(input)}`);
    }
    return String(input);
  }
  if (typeof input !== 'string') {
    throw new TypeError(`Expected decimal string or number, received ${typeof input}`);
  }
  return input;
}

function parseExactUnsignedRational(raw: string): {
  numerator: bigint;
  denominator: bigint;
  fractionalDigits: number;
} {
  if (raw.length === 0) {
    throw new RangeError('Decimal amount must not be empty');
  }
  if (raw.includes('e') || raw.includes('E')) {
    throw new RangeError(`Scientific notation is not allowed: "${raw}"`);
  }
  if (raw.startsWith('-')) {
    throw new RangeError(`Negative decimal amount is not allowed: "${raw}"`);
  }
  if (!BASE10_UNSIGNED_DECIMAL_RE.test(raw)) {
    throw new RangeError(`Invalid base-10 decimal amount: "${raw}"`);
  }
  const dotIndex = raw.indexOf('.');
  if (dotIndex === -1) {
    return {
      numerator: BigInt(raw),
      denominator: 1n,
      fractionalDigits: 0,
    };
  }
  const whole = raw.slice(0, dotIndex);
  const fraction = raw.slice(dotIndex + 1);
  return {
    numerator: BigInt(whole + fraction),
    denominator: 10n ** BigInt(fraction.length),
    fractionalDigits: fraction.length,
  };
}

/**
 * Parse a validated base-10 decimal USD amount into exact integer `femto_usd`.
 * Uses pure string digit-shifting with zero float multiplication.
 */
export function parseExactDecimalToFemtoUsd(
  input: string | number,
  options: ParseDecimalOptions,
): bigint {
  const raw = normalizeDecimalInput(input);
  const { fractionalDigits } = parseExactUnsignedRational(raw);
  if (fractionalDigits > options.maxFractionalDigits) {
    throw new RangeError(
      `Decimal "${raw}" exceeds maximum ${options.maxFractionalDigits} fractional digits`,
    );
  }
  const dotIndex = raw.indexOf('.');
  const whole = dotIndex === -1 ? raw : raw.slice(0, dotIndex);
  const fraction = dotIndex === -1 ? '' : raw.slice(dotIndex + 1);
  const paddedFraction = fraction.padEnd(15, '0');
  const result = BigInt(whole + paddedFraction);

  if (result < 0n || result > MAX_FEMTO_USD) {
    throw new RangeError(
      `Amount "${raw}" is outside allowed bounds [0, ${MAX_FEMTO_USD.toString()} femto_usd]`,
    );
  }
  if (options.allowZero === false && result === 0n) {
    throw new RangeError(`Amount "${raw}" must be strictly positive`);
  }
  return result;
}

/**
 * Convert a USD-per-1M-tokens rate (with optional exact multiplier) into an
 * exact integer `femto_usd` per single token. Rejects any rate or multiplier
 * implying a sub-`femto_usd` fraction per token.
 *
 * Example: `ratePer1MToFemtoPerToken('0.075', '1.25') === 93_750_000n`.
 */
export function ratePer1MToFemtoPerToken(
  ratePer1MUsd: string | number,
  multiplier?: string | number,
): bigint {
  const ratePer1MFemto = parseExactDecimalToFemtoUsd(ratePer1MUsd, {
    maxFractionalDigits: 9,
    allowZero: true,
  });
  if (multiplier === undefined) {
    if (ratePer1MFemto % TOKENS_PER_MILLION !== 0n) {
      throw new RangeError(
        `Rate "${String(ratePer1MUsd)}" per 1M tokens yields a sub-femto_usd fraction per token`,
      );
    }
    return ratePer1MFemto / TOKENS_PER_MILLION;
  }

  const multRaw = normalizeDecimalInput(multiplier);
  const mult = parseExactUnsignedRational(multRaw);
  const numerator = ratePer1MFemto * mult.numerator;
  const denominator = TOKENS_PER_MILLION * mult.denominator;
  if (numerator % denominator !== 0n) {
    throw new RangeError(
      `Rate "${String(ratePer1MUsd)}" * multiplier "${multRaw}" yields a sub-femto_usd fraction per token`,
    );
  }
  const perToken = numerator / denominator;
  if (perToken > MAX_FEMTO_USD) {
    throw new RangeError('Per-token rate exceeds MAX_FEMTO_USD');
  }
  return perToken;
}

/**
 * Euclidean division from `femto_usd` to `(nano_usd, carryFemto)` such that:
 *   `nano * 1_000_000n + carryFemto === femto`
 *   `0n <= carryFemto < 1_000_000n`
 * Works identically for positive, zero, and negative `femto` values.
 */
export function euclideanDivideFemtoToNano(femto: bigint): {
  nano: bigint;
  carryFemto: bigint;
} {
  let nano = femto / FEMTO_PER_NANO;
  let carryFemto = femto % FEMTO_PER_NANO;
  if (carryFemto < 0n) {
    nano -= 1n;
    carryFemto += FEMTO_PER_NANO;
  }
  return { nano, carryFemto };
}

/** Floor `femto_usd` to `nano_usd` (conservative for caller `availableNano`). */
export function floorFemtoToNano(femto: bigint): bigint {
  return euclideanDivideFemtoToNano(femto).nano;
}

/** Ceiling `femto_usd` to `nano_usd` (conservative for `heldNano` and `providerMismatchDebtNano`). */
export function ceilFemtoToNano(femto: bigint): bigint {
  if (femto === 0n) {
    return 0n;
  }
  const { nano, carryFemto } = euclideanDivideFemtoToNano(femto);
  return carryFemto > 0n ? nano + 1n : nano;
}

/** Parse a canonical base-10 integer string into `bigint`. */
export function parseBigIntString(value: string, fieldName: string): bigint {
  if (typeof value !== 'string' || !BASE10_INTEGER_RE.test(value)) {
    throw new RangeError(
      `Expected canonical base-10 integer string for ${fieldName}, received ${JSON.stringify(value)}`,
    );
  }
  return BigInt(value);
}

/**
 * Deterministic canonical JSON serialization with lexicographically sorted
 * object keys for stable UTF-8 byte bounding.
 */
export function canonicalSerializeForBound(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSerializeForBound(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const v = record[key];
    if (v === undefined) {
      continue;
    }
    pairs.push(`${JSON.stringify(key)}:${canonicalSerializeForBound(v)}`);
  }
  return `{${pairs.join(',')}}`;
}

export interface HardInputCeilingParams {
  model: string;
  provider?: string;
  /** Canonical serialized post-redaction request string (or object to serialize canonically). */
  canonicalSerializedRequest: string | unknown;
  messageCount: number;
  toolCount?: number;
  /** True when the request includes images, audio, video, or binary payloads. */
  hasMultimodalOrBinary?: boolean;
  /** Exact token count from a provider-family tokenizer or preflight endpoint. */
  exactTokenizerInputTokens?: number;
  /** Pinned maximum visible output tokens allowed for the request. */
  pinnedMaxTokens: number;
  /** Maximum reasoning/thinking tokens allowed (if supported by model). */
  maxReasoningTokens?: number;
  /** Exact integer femto_usd per input token rates across all input rate classes. */
  rates: {
    uncachedInputFemtoPerToken: bigint;
    cacheReadFemtoPerToken?: bigint;
    cacheWrite5mFemtoPerToken?: bigint;
    cacheWrite1hFemtoPerToken?: bigint;
    visibleOutputFemtoPerToken: bigint;
    reasoningOutputFemtoPerToken?: bigint;
  };
  /** Enforced policy mode; defaults to 'hard' (fails closed when multimodal lacks preflight count). */
  mode?: 'hard' | 'warn';
}

export interface HardInputCeilingResult {
  inputTokenBound: number;
  worstInputRateFemto: bigint;
  worstOutputRateFemto: bigint;
  inputCeilingFemto: bigint;
  outputCeilingFemto: bigint;
  totalCeilingFemto: bigint;
  boundSource: 'exact_tokenizer' | 'utf8_byte_upper_bound';
}

const utf8Encoder = new TextEncoder();

function maxBigInt(...values: Array<bigint | undefined>): bigint {
  let result = 0n;
  for (const v of values) {
    if (v !== undefined && v > result) {
      result = v;
    }
  }
  return result;
}

/**
 * Compute conservative worst-case hold in `femto_usd` over a post-redaction
 * serialized provider request (ADR-0076 §4).
 *
 * - Never uses approximate char/3.5 heuristics.
 * - Uses `exactTokenizerInputTokens` when provided.
 * - Otherwise computes `utf8ByteLength(canonicalSerializedRequest) + 64 * (messageCount + toolCount + 1)`.
 * - Fails closed with `KB_QUOTA_INPUT_BOUND_UNAVAILABLE` on multimodal/binary
 *   payloads lacking a preflight token count under `mode: 'hard'`.
 */
export function computeHardInputCeilingFemto(
  params: HardInputCeilingParams,
): HardInputCeilingResult {
  const mode = params.mode ?? 'hard';
  const toolCount = params.toolCount ?? 0;
  const maxReasoningTokens = params.maxReasoningTokens ?? 0;

  if (params.messageCount < 0 || !Number.isInteger(params.messageCount)) {
    throw new RangeError('messageCount must be a non-negative integer');
  }
  if (toolCount < 0 || !Number.isInteger(toolCount)) {
    throw new RangeError('toolCount must be a non-negative integer');
  }
  if (params.pinnedMaxTokens < 0 || !Number.isInteger(params.pinnedMaxTokens)) {
    throw new RangeError('pinnedMaxTokens must be a non-negative integer');
  }
  if (maxReasoningTokens < 0 || !Number.isInteger(maxReasoningTokens)) {
    throw new RangeError('maxReasoningTokens must be a non-negative integer');
  }

  let inputTokenBound: number;
  let boundSource: HardInputCeilingResult['boundSource'];

  if (params.exactTokenizerInputTokens !== undefined) {
    if (
      !Number.isInteger(params.exactTokenizerInputTokens) ||
      params.exactTokenizerInputTokens < 0
    ) {
      throw new RangeError(
        'exactTokenizerInputTokens must be a non-negative integer',
      );
    }
    inputTokenBound = params.exactTokenizerInputTokens;
    boundSource = 'exact_tokenizer';
  } else if (params.hasMultimodalOrBinary && mode === 'hard') {
    throw new ErrorEnvelopeError(
      createErrorEnvelope('KB_QUOTA_INPUT_BOUND_UNAVAILABLE', {
        details: {
          model: params.model,
          ...(params.provider ? { provider: params.provider } : {}),
          reason: 'multimodal_payload_missing_preflight_count',
        },
      }),
    );
  } else {
    const serialized =
      typeof params.canonicalSerializedRequest === 'string'
        ? params.canonicalSerializedRequest
        : canonicalSerializeForBound(params.canonicalSerializedRequest);
    const utf8Bytes = utf8Encoder.encode(serialized).byteLength;
    inputTokenBound = utf8Bytes + 64 * (params.messageCount + toolCount + 1);
    boundSource = 'utf8_byte_upper_bound';
  }

  const worstInputRateFemto = maxBigInt(
    params.rates.uncachedInputFemtoPerToken,
    params.rates.cacheReadFemtoPerToken,
    params.rates.cacheWrite5mFemtoPerToken,
    params.rates.cacheWrite1hFemtoPerToken,
  );
  const worstOutputRateFemto = maxBigInt(
    params.rates.visibleOutputFemtoPerToken,
    params.rates.reasoningOutputFemtoPerToken,
  );

  const inputCeilingFemto = BigInt(inputTokenBound) * worstInputRateFemto;
  const outputCeilingFemto =
    (BigInt(params.pinnedMaxTokens) + BigInt(maxReasoningTokens)) *
    worstOutputRateFemto;
  const totalCeilingFemto = inputCeilingFemto + outputCeilingFemto;

  return {
    inputTokenBound,
    worstInputRateFemto,
    worstOutputRateFemto,
    inputCeilingFemto,
    outputCeilingFemto,
    totalCeilingFemto,
    boundSource,
  };
}
