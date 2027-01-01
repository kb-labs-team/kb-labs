import { describe, expect, it } from 'vitest';
import {
  formatCompactUnit,
  formatDualUnit,
  isQuotaMetric,
  isQuotaResource,
  isQuotaScope,
  isQuotaWindow,
  parseBoostAmountToCanonical,
  parseBytesToCanonical,
  parseCountToCanonical,
  parseLimitToCanonical,
  parseThresholds,
  parseUsdFallbackRate,
  parseUsdToNanoCanonical,
} from '../units.js';

describe('quota unit guards', () => {
  it('validates canonical metrics, scopes, windows, and resources', () => {
    expect(isQuotaMetric('ai.cost_nano_usd')).toBe(true);
    expect(isQuotaMetric('storage.stored_bytes')).toBe(true);
    expect(isQuotaMetric('vectorStore.stored_vectors')).toBe(true);
    expect(isQuotaMetric('toString')).toBe(false);
    expect(isQuotaMetric('unknown.metric')).toBe(false);

    expect(isQuotaScope('tenant')).toBe(true);
    expect(isQuotaScope('automation')).toBe(true);
    expect(isQuotaScope('org')).toBe(false);

    expect(isQuotaWindow('calendar_month')).toBe(true);
    expect(isQuotaWindow('gauge')).toBe(true);
    expect(isQuotaWindow('year')).toBe(false);

    expect(isQuotaResource('runtime.fs')).toBe(true);
    expect(isQuotaResource('vectorStore')).toBe(true);
    expect(isQuotaResource('gpu')).toBe(false);
  });
});

describe('dual-unit parsing', () => {
  it('parses USD, bytes, and count limits exactly using bigint math', () => {
    expect(parseUsdToNanoCanonical('$25')).toBe('25000000000');
    expect(parseUsdToNanoCanonical('25.50usd')).toBe('25500000000');
    expect(parseUsdToNanoCanonical('25000000000nano')).toBe('25000000000');
    expect(parseUsdToNanoCanonical('25000000000nano_usd')).toBe('25000000000');
    expect(parseUsdFallbackRate('$15.50')).toBe('15.50');
    expect(parseUsdFallbackRate('12 usd')).toBe('12');

    expect(parseLimitToCanonical('$25', 'ai.cost_nano_usd')).toBe('25000000000');
    expect(parseLimitToCanonical('25', 'ai.cost_nano_usd')).toBe('25000000000');
    expect(parseLimitToCanonical('25.50', 'ai.cost_nano_usd')).toBe('25500000000');
    expect(parseLimitToCanonical('25000000000nano', 'ai.cost_nano_usd')).toBe('25000000000');

    expect(parseBytesToCanonical('512B')).toBe('512');
    expect(parseBytesToCanonical('2KiB')).toBe('2048');
    expect(parseBytesToCanonical('5MiB')).toBe('5242880');
    expect(parseBytesToCanonical('10GB')).toBe('10000000000');
    expect(parseLimitToCanonical('10GiB', 'storage.stored_bytes')).toBe('10737418240');
    expect(parseLimitToCanonical('1.5GiB', 'storage.stored_bytes')).toBe('1610612736');
    expect(parseLimitToCanonical('1048576', 'storage.stored_bytes')).toBe('1048576');

    expect(parseCountToCanonical('1.5m')).toBe('1500000');
    expect(parseCountToCanonical('2b')).toBe('2000000000');
    expect(parseLimitToCanonical('250k', 'vectorStore.stored_vectors')).toBe('250000');
    expect(parseLimitToCanonical('250000', 'vectorStore.stored_vectors')).toBe('250000');
    expect(parseLimitToCanonical('1.2k', 'vectorStore.stored_vectors')).toBe('1200');

    expect(parseBoostAmountToCanonical('$10')).toBe('10000000000');
    expect(parseBoostAmountToCanonical('100usd')).toBe('100000000000');
    expect(parseBoostAmountToCanonical('5GiB')).toBe('5368709120');
    expect(parseBoostAmountToCanonical('50k')).toBe('50000');
    expect(parseBoostAmountToCanonical('999')).toBe('999');
  });

  it('rejects invalid limits, boost amounts, and thresholds', () => {
    expect(() => parseUsdToNanoCanonical('')).toThrow();
    expect(() => parseUsdToNanoCanonical('0nano')).toThrow();
    expect(() => parseLimitToCanonical('0', 'ai.cost_nano_usd')).toThrow();
    expect(() => parseLimitToCanonical('-5', 'ai.cost_nano_usd')).toThrow();

    expect(() => parseBytesToCanonical('0')).toThrow();
    expect(() => parseBytesToCanonical('1.5')).toThrow();
    expect(() => parseBytesToCanonical('0.5B')).toThrow();
    expect(() => parseLimitToCanonical('10apples', 'storage.stored_bytes')).toThrow();

    expect(() => parseCountToCanonical('0')).toThrow();
    expect(() => parseCountToCanonical('1.5')).toThrow();
    expect(() => parseCountToCanonical('10apples')).toThrow();
    expect(() => parseCountToCanonical('1.2345k')).toThrow();

    expect(() => parseBoostAmountToCanonical('')).toThrow();
    expect(() => parseBoostAmountToCanonical('0')).toThrow();
    expect(() => parseBoostAmountToCanonical('1.5')).toThrow();
    expect(() => parseBoostAmountToCanonical('12widgets')).toThrow();

    expect(parseThresholds(undefined)).toBeUndefined();
    expect(parseThresholds('100,50,80,80')).toEqual([50, 80, 100]);
    expect(() => parseThresholds(' , ')).toThrow();
    expect(() => parseThresholds('50.5')).toThrow();
    expect(() => parseThresholds('0,80')).toThrow();
    expect(() => parseThresholds('120')).toThrow();
  });
});

describe('dual-unit formatting', () => {
  it('formats USD, bytes, and counts calmly without float drift', () => {
    expect(formatCompactUnit('25000000000', 'ai.cost_nano_usd')).toBe('$25.00');
    expect(formatCompactUnit('500000', 'ai.cost_nano_usd')).toBe('$0.0005');
    expect(formatDualUnit('25000000000', 'ai.cost_nano_usd')).toBe('$25.00 (25,000,000,000 nano)');

    expect(formatCompactUnit('512', 'storage.stored_bytes')).toBe('512 B');
    expect(formatDualUnit('512', 'storage.stored_bytes')).toBe('512 B');
    expect(formatCompactUnit('2048', 'storage.stored_bytes')).toBe('2 KiB');
    expect(formatCompactUnit('5242880', 'storage.stored_bytes')).toBe('5 MiB');
    expect(formatDualUnit('10737418240', 'storage.stored_bytes')).toBe('10 GiB (10,737,418,240 B)');
    expect(formatCompactUnit(String(2n * 1024n ** 4n), 'storage.stored_bytes')).toBe('2 TiB');

    expect(formatCompactUnit('42', 'vectorStore.stored_vectors')).toBe('42');
    expect(formatDualUnit('42', 'vectorStore.stored_vectors')).toBe('42');
    expect(formatDualUnit('250000', 'vectorStore.stored_vectors')).toBe('250k (250,000)');
    expect(formatCompactUnit('1500000', 'vectorStore.stored_vectors')).toBe('1.50m');
    expect(formatCompactUnit('2000000000', 'vectorStore.stored_vectors')).toBe('2b');
  });
});
