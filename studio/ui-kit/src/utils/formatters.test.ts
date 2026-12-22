import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatCompactDateTime,
  formatDuration,
  formatErrorMessage,
  formatMs,
  formatNumber,
  formatPercent,
  formatRelativeTime,
  formatShortSha,
} from './formatters';

describe('shared formatters', () => {
  const now = Date.parse('2026-12-22T10:00:00.000Z');

  it('formats relative time concisely', () => {
    expect(formatRelativeTime(null, now)).toBe('—');
    expect(formatRelativeTime('invalid', now)).toBe('—');
    expect(formatRelativeTime('2026-12-22T09:59:45.000Z', now)).toBe('Just now');
    expect(formatRelativeTime('2026-12-22T09:55:00.000Z', now)).toBe('5m ago');
    expect(formatRelativeTime('2026-12-22T08:00:00.000Z', now)).toBe('2h ago');
    expect(formatRelativeTime('2026-12-19T10:00:00.000Z', now)).toBe('3d ago');
  });

  it('formats compact dates safely', () => {
    expect(formatCompactDateTime(undefined)).toBe('—');
    expect(formatCompactDateTime('2026-12-22T09:26:00.000Z', 'UTC')).toContain('22');
  });

  it('formats durations consistently', () => {
    expect(formatDuration(undefined)).toBe('—');
    expect(formatDuration(-5)).toBe('—');
    expect(formatDuration(420)).toBe('420ms');
    expect(formatDuration(18_000)).toBe('18s');
    expect(formatDuration(134_000)).toBe('2m 14s');
    expect(formatDuration(3_900_000)).toBe('1h 05m');
  });

  it('formats byte sizes consistently', () => {
    expect(formatBytes(null)).toBe('—');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(199_250)).toBe('194.58 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5 MB');
  });

  it('formats short SHAs', () => {
    expect(formatShortSha('')).toBe('—');
    expect(formatShortSha('abcdef1234567890')).toBe('abcdef1');
    expect(formatShortSha('abcdef1234567890', 8)).toBe('abcdef12');
  });

  it('formats numbers safely', () => {
    expect(formatNumber(null)).toBe('—');
    expect(formatNumber(Number.NaN)).toBe('—');
    expect(formatNumber(42)).toBe('42');
    expect(formatNumber(12345).replace(/\D/g, '')).toBe('12345');
  });

  it('formats percentages', () => {
    expect(formatPercent(undefined)).toBe('—');
    expect(formatPercent(42)).toBe('42%');
    expect(formatPercent(42.56)).toBe('42.6%');
    expect(formatPercent(0.425, { isRatio: true })).toBe('42.5%');
    expect(formatPercent(0.42, { isRatio: true, digits: 0 })).toBe('42%');
  });

  it('formats milliseconds', () => {
    expect(formatMs(null)).toBe('—');
    expect(formatMs(-1)).toBe('—');
    expect(formatMs(12.4)).toBe('12.4ms');
    expect(formatMs(420)).toBe('420ms');
    expect(formatMs(30_000)).toBe('30s');
    expect(formatMs(30_000, { compact: false }).replace(/\s+/g, ' ')).toMatch(/30.?000 ms/);
  });

  it('extracts user-facing error messages with optional hint', () => {
    expect(formatErrorMessage(new Error('Boom'))).toBe('Boom');
    const withHint = Object.assign(new Error('Auth failed.'), { hint: 'Sign in again.' });
    expect(formatErrorMessage(withHint)).toBe('Auth failed. Sign in again.');
    expect(formatErrorMessage('Direct failure')).toBe('Direct failure');
    expect(formatErrorMessage(null, 'Fallback')).toBe('Fallback');
  });
});
