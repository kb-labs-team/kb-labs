/**
 * Dual-unit parsing and calm human formatting for `kb quotas` (ADR-0075 Rev 10).
 *
 * All USD conversions use exact `bigint` arithmetic via `@kb-labs/core-platform`
 * (`parseExactDecimalToFemtoUsd` / `FEMTO_PER_NANO` / `NANO_PER_USD`). Zero
 * floating-point multiplication is permitted in financial paths.
 */

import {
  FEMTO_PER_NANO,
  NANO_PER_USD,
  parseBigIntString,
  parseExactDecimalToFemtoUsd,
  type QuotaMetric,
  type QuotaResource,
  type QuotaScopeType,
  type QuotaWindow,
} from '@kb-labs/core-platform';

export type MetricUnitKind = 'usd_nano' | 'bytes' | 'count';

export interface MetricDescriptor {
  resource: QuotaResource;
  unit: MetricUnitKind;
}

export const QUOTA_METRIC_CATALOG: Readonly<Record<QuotaMetric, MetricDescriptor>> = {
  'ai.cost_nano_usd': { resource: 'llm', unit: 'usd_nano' },
  'llm.tokens': { resource: 'llm', unit: 'count' },
  'llm.rpm': { resource: 'llm', unit: 'count' },
  'llm.max_tokens_per_request': { resource: 'llm', unit: 'count' },
  'embeddings.tokens': { resource: 'embeddings', unit: 'count' },
  'embeddings.rpm': { resource: 'embeddings', unit: 'count' },
  'embeddings.max_batch_items': { resource: 'embeddings', unit: 'count' },
  'vectorStore.stored_vectors': { resource: 'vectorStore', unit: 'count' },
  'vectorStore.write_ops': { resource: 'vectorStore', unit: 'count' },
  'vectorStore.write_ops_per_min': { resource: 'vectorStore', unit: 'count' },
  'vectorStore.max_upsert_batch': { resource: 'vectorStore', unit: 'count' },
  'storage.stored_bytes': { resource: 'storage', unit: 'bytes' },
  'storage.write_bytes': { resource: 'storage', unit: 'bytes' },
  'storage.max_object_bytes': { resource: 'storage', unit: 'bytes' },
  'fs.run_write_bytes': { resource: 'runtime.fs', unit: 'bytes' },
  'fs.max_single_write_bytes': { resource: 'runtime.fs', unit: 'bytes' },
  'documentDatabase.stored_bytes': { resource: 'documentDatabase', unit: 'bytes' },
  'documentDatabase.write_ops': { resource: 'documentDatabase', unit: 'count' },
  'documentDatabase.write_ops_per_min': { resource: 'documentDatabase', unit: 'count' },
  'documentDatabase.max_doc_bytes': { resource: 'documentDatabase', unit: 'bytes' },
  'kvStore.stored_bytes': { resource: 'kvStore', unit: 'bytes' },
  'kvStore.write_ops': { resource: 'kvStore', unit: 'count' },
  'kvStore.write_ops_per_min': { resource: 'kvStore', unit: 'count' },
  'kvStore.max_value_bytes': { resource: 'kvStore', unit: 'bytes' },
  'notifier.deliveries': { resource: 'notifier', unit: 'count' },
  'eventBus.publishes_per_min': { resource: 'eventBus', unit: 'count' },
  'eventBus.max_payload_bytes': { resource: 'eventBus', unit: 'bytes' },
  'cache.max_value_bytes': { resource: 'cache', unit: 'bytes' },
};

export const QUOTA_SCOPES: readonly QuotaScopeType[] = [
  'installation',
  'tenant',
  'project_default',
  'project',
  'user_default',
  'user',
  'automation',
  'app',
];

export const QUOTA_WINDOWS: readonly QuotaWindow[] = [
  'minute',
  'hour',
  'day',
  'calendar_month',
  'per_call',
  'per_execution',
  'gauge',
];

export const QUOTA_RESOURCES: readonly QuotaResource[] = [
  'llm',
  'embeddings',
  'vectorStore',
  'storage',
  'runtime.fs',
  'documentDatabase',
  'kvStore',
  'notifier',
  'eventBus',
  'cache',
];

export function isQuotaMetric(value: string): value is QuotaMetric {
  return Object.prototype.hasOwnProperty.call(QUOTA_METRIC_CATALOG, value);
}

export function isQuotaScope(value: string): value is QuotaScopeType {
  return (QUOTA_SCOPES as readonly string[]).includes(value);
}

export function isQuotaWindow(value: string): value is QuotaWindow {
  return (QUOTA_WINDOWS as readonly string[]).includes(value);
}

export function isQuotaResource(value: string): value is QuotaResource {
  return (QUOTA_RESOURCES as readonly string[]).includes(value);
}

const BYTE_UNITS: Readonly<Record<string, bigint>> = {
  b: 1n,
  kib: 1024n,
  mib: 1024n ** 2n,
  gib: 1024n ** 3n,
  tib: 1024n ** 4n,
  kb: 1000n,
  mb: 1000n ** 2n,
  gb: 1000n ** 3n,
  tb: 1000n ** 4n,
};

const COUNT_UNITS: Readonly<Record<string, bigint>> = {
  k: 1_000n,
  m: 1_000_000n,
  b: 1_000_000_000n,
};

const UNSIGNED_INT_RE = /^\d+$/;
const SCALED_RE = /^(\d+(?:\.\d+)?)\s*([a-zA-Z_]+)?$/;

function multiplyExactDecimal(decimal: string, factor: bigint, label: string): bigint {
  const dotIndex = decimal.indexOf('.');
  if (dotIndex === -1) {
    return BigInt(decimal) * factor;
  }
  const whole = decimal.slice(0, dotIndex);
  const fraction = decimal.slice(dotIndex + 1);
  const numerator = BigInt(whole + fraction) * factor;
  const denominator = 10n ** BigInt(fraction.length);
  if (numerator % denominator !== 0n) {
    throw new RangeError(`${label} "${decimal}" does not convert to an exact whole canonical integer.`);
  }
  return numerator / denominator;
}

/**
 * Parse a human USD value (`$25`, `25.50`, `25usd`) or explicit canonical nano
 * value (`25000000000nano`, `25000000000nano_usd`) into exact `nano_usd` string.
 */
export function parseUsdToNanoCanonical(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new RangeError('USD limit must not be empty.');
  }

  const nanoMatch = /^(\d+)\s*(?:nano|nano_usd)$/i.exec(trimmed);
  if (nanoMatch?.[1] !== undefined) {
    const value = BigInt(nanoMatch[1]);
    if (value <= 0n) {
      throw new RangeError('USD limit must be greater than zero.');
    }
    return value.toString();
  }

  const stripped = trimmed
    .replace(/^\$\s*/, '')
    .replace(/\s*usd$/i, '')
    .trim();

  const femto = parseExactDecimalToFemtoUsd(stripped, {
    maxFractionalDigits: 9,
    allowZero: false,
  });
  if (femto % FEMTO_PER_NANO !== 0n) {
    throw new RangeError(`USD amount "${raw}" exceeds nano_usd precision (max 9 fractional digits).`);
  }
  return (femto / FEMTO_PER_NANO).toString();
}

/**
 * Validate and normalize a USD-per-1M-tokens fallback rate (`$15`, `15.50`).
 */
export function parseUsdFallbackRate(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed
    .replace(/^\$\s*/, '')
    .replace(/\s*usd$/i, '')
    .trim();
  // Validate via exact femto parser (max 9 fractional digits, non-negative).
  parseExactDecimalToFemtoUsd(stripped, {
    maxFractionalDigits: 9,
    allowZero: false,
  });
  return stripped;
}

/**
 * Parse a human byte quantity (`10GiB`, `512MiB`, `1.5GiB`, `10GB`) or exact
 * canonical integer byte count into a canonical base-10 integer string.
 */
export function parseBytesToCanonical(raw: string): string {
  const trimmed = raw.trim();
  const match = SCALED_RE.exec(trimmed);
  if (!match?.[1]) {
    throw new RangeError(`Invalid byte limit "${raw}". Use e.g. 10GiB, 512MiB, 10GB, or an integer byte count.`);
  }
  const numeric = match[1];
  const suffix = (match[2] ?? '').toLowerCase();
  if (!suffix) {
    if (!UNSIGNED_INT_RE.test(numeric)) {
      throw new RangeError(`Bare byte limit "${raw}" must be a whole integer.`);
    }
    const bytes = BigInt(numeric);
    if (bytes <= 0n) {
      throw new RangeError('Byte limit must be greater than zero.');
    }
    return bytes.toString();
  }
  const factor = BYTE_UNITS[suffix];
  if (factor === undefined) {
    throw new RangeError(`Unknown byte unit "${match[2]}". Use B, KiB, MiB, GiB, TiB, KB, MB, GB, or TB.`);
  }
  const bytes = multiplyExactDecimal(numeric, factor, 'Byte limit');
  if (bytes <= 0n) {
    throw new RangeError('Byte limit must be greater than zero.');
  }
  return bytes.toString();
}

/**
 * Parse a human count (`250k`, `1.5m`, `2b`) or exact canonical integer count
 * into a canonical base-10 integer string.
 */
export function parseCountToCanonical(raw: string): string {
  const trimmed = raw.trim();
  const match = SCALED_RE.exec(trimmed);
  if (!match?.[1]) {
    throw new RangeError(`Invalid count limit "${raw}". Use e.g. 250k, 1.5m, or an integer count.`);
  }
  const numeric = match[1];
  const suffix = (match[2] ?? '').toLowerCase();
  if (!suffix) {
    if (!UNSIGNED_INT_RE.test(numeric)) {
      throw new RangeError(`Bare count limit "${raw}" must be a whole integer.`);
    }
    const count = BigInt(numeric);
    if (count <= 0n) {
      throw new RangeError('Count limit must be greater than zero.');
    }
    return count.toString();
  }
  const factor = COUNT_UNITS[suffix];
  if (factor === undefined) {
    throw new RangeError(`Unknown count suffix "${match[2]}". Use k, m, b, or a plain integer.`);
  }
  const count = multiplyExactDecimal(numeric, factor, 'Count limit');
  if (count <= 0n) {
    throw new RangeError('Count limit must be greater than zero.');
  }
  return count.toString();
}

/**
 * Parse a human dual-unit limit string according to the target `QuotaMetric`.
 */
export function parseLimitToCanonical(raw: string, metric: QuotaMetric): string {
  const descriptor = QUOTA_METRIC_CATALOG[metric];
  switch (descriptor.unit) {
    case 'usd_nano':
      return parseUsdToNanoCanonical(raw);
    case 'bytes':
      return parseBytesToCanonical(raw);
    case 'count':
      return parseCountToCanonical(raw);
  }
}

/**
 * Parse a boost `--amount` value when the policy metric may not be known locally.
 * Recognizes `$...` / `usd` / `nano`, byte units (`GiB`, `MiB`, `KiB`, `B`, `GB`, ...),
 * count suffixes (`k`, `m`, `b`), and exact canonical integers.
 */
export function parseBoostAmountToCanonical(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new RangeError('Boost amount must not be empty.');
  }
  if (trimmed.startsWith('$') || /(?:usd|nano|nano_usd)$/i.test(trimmed)) {
    return parseUsdToNanoCanonical(trimmed);
  }
  const match = SCALED_RE.exec(trimmed);
  if (!match?.[1]) {
    throw new RangeError(`Invalid boost amount "${raw}". Use e.g. $25, 10GiB, 250k, or a canonical integer.`);
  }
  const suffix = (match[2] ?? '').toLowerCase();
  if (!suffix) {
    if (!UNSIGNED_INT_RE.test(match[1])) {
      throw new RangeError(`Bare boost amount "${raw}" must be a whole integer.`);
    }
    const value = BigInt(match[1]);
    if (value <= 0n) {
      throw new RangeError('Boost amount must be greater than zero.');
    }
    return value.toString();
  }
  if (BYTE_UNITS[suffix] !== undefined) {
    return parseBytesToCanonical(trimmed);
  }
  if (COUNT_UNITS[suffix] !== undefined) {
    return parseCountToCanonical(trimmed);
  }
  throw new RangeError(`Unknown boost amount unit "${match[2]}". Use $, GiB, MiB, KiB, B, k, m, b, or a canonical integer.`);
}

/**
 * Parse comma-separated alert thresholds (e.g. `"50,80,100"`).
 */
export function parseThresholds(raw: string | undefined): number[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new RangeError('Thresholds must contain at least one integer percentage between 1 and 100.');
  }
  const parsed: number[] = [];
  for (const part of parts) {
    if (!UNSIGNED_INT_RE.test(part)) {
      throw new RangeError(`Invalid threshold "${part}". Expected integer percentages like 50,80,100.`);
    }
    const value = Number(part);
    if (!Number.isInteger(value) || value < 1 || value > 100) {
      throw new RangeError(`Threshold "${part}" must be between 1 and 100.`);
    }
    parsed.push(value);
  }
  return [...new Set(parsed)].sort((a, b) => a - b);
}

// ═══════════════════════════════════════════════════════════════════════════
// FORMATTING
// ═══════════════════════════════════════════════════════════════════════════

function addThousandsSeparators(digits: string): string {
  const negative = digits.startsWith('-');
  const abs = negative ? digits.slice(1) : digits;
  const formatted = abs.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return negative ? `-${formatted}` : formatted;
}

function formatNanoUsdHuman(nano: bigint): string {
  const negative = nano < 0n;
  const abs = negative ? -nano : nano;
  const whole = abs / NANO_PER_USD;
  const frac = (abs % NANO_PER_USD).toString().padStart(9, '0');
  const trimmedFrac = frac.replace(/0+$/, '');
  const displayFrac = trimmedFrac.length <= 2 ? frac.slice(0, 2) : trimmedFrac;
  return `${negative ? '-' : ''}$${addThousandsSeparators(whole.toString())}.${displayFrac}`;
}

function formatScaledBigInt(value: bigint, unitBase: bigint, unitLabel: string): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / unitBase;
  const rem = abs % unitBase;
  const hundredths = (rem * 100n) / unitBase;
  const fracStr = hundredths.toString().padStart(2, '0');
  const display = fracStr === '00' ? `${whole.toString()}` : `${whole.toString()}.${fracStr}`;
  return `${negative ? '-' : ''}${display} ${unitLabel}`;
}

function formatBytesHuman(bytes: bigint): string {
  const abs = bytes < 0n ? -bytes : bytes;
  const tib = 1024n ** 4n;
  const gib = 1024n ** 3n;
  const mib = 1024n ** 2n;
  const kib = 1024n;
  if (abs >= tib) { return formatScaledBigInt(bytes, tib, 'TiB'); }
  if (abs >= gib) { return formatScaledBigInt(bytes, gib, 'GiB'); }
  if (abs >= mib) { return formatScaledBigInt(bytes, mib, 'MiB'); }
  if (abs >= kib) { return formatScaledBigInt(bytes, kib, 'KiB'); }
  return `${addThousandsSeparators(bytes.toString())} B`;
}

function formatCountHuman(count: bigint): string {
  const abs = count < 0n ? -count : count;
  if (abs >= 1_000_000_000n && abs % 1_000_000n === 0n) {
    return `${formatScaledBigInt(count, 1_000_000_000n, 'b').replace(' b', 'b')}`;
  }
  if (abs >= 1_000_000n && abs % 1_000n === 0n) {
    return `${formatScaledBigInt(count, 1_000_000n, 'm').replace(' m', 'm')}`;
  }
  if (abs >= 1_000n && abs % 1_000n === 0n) {
    return `${count / 1_000n}k`;
  }
  return addThousandsSeparators(count.toString());
}

/**
 * Format a canonical value in its calm human unit (`$25.00`, `10 GiB`, `250k`).
 */
export function formatCompactUnit(canonical: string, metric: QuotaMetric): string {
  const value = parseBigIntString(canonical, metric);
  const unit = QUOTA_METRIC_CATALOG[metric].unit;
  switch (unit) {
    case 'usd_nano':
      return formatNanoUsdHuman(value);
    case 'bytes':
      return formatBytesHuman(value);
    case 'count':
      return formatCountHuman(value);
  }
}

/**
 * Format a canonical value with both human and exact canonical units
 * (e.g. `$25.00 (25,000,000,000 nano)`, `10 GiB (10,737,418,240 B)`, `250k (250,000)`).
 */
export function formatDualUnit(canonical: string, metric: QuotaMetric): string {
  const value = parseBigIntString(canonical, metric);
  const human = formatCompactUnit(canonical, metric);
  const exact = addThousandsSeparators(value.toString());
  const unit = QUOTA_METRIC_CATALOG[metric].unit;
  switch (unit) {
    case 'usd_nano':
      return `${human} (${exact} nano)`;
    case 'bytes':
      return value < 1024n && value > -1024n ? human : `${human} (${exact} B)`;
    case 'count':
      return human === exact ? human : `${human} (${exact})`;
  }
}
