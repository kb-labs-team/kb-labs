/**
 * @module @kb-labs/studio-ui-kit/utils/formatters
 * Shared zero-dependency formatters for Studio shell and plugin pages.
 */

const compactDateFormatCache = new Map<string, Intl.DateTimeFormat>();
const fullDateFormatCache = new Map<string, Intl.DateTimeFormat>();
const numberFormatCache = new Map<string, Intl.NumberFormat>();
const relativeTimeFormatCache = new Map<string, Intl.RelativeTimeFormat>();

const DURATION_AND_SIZE_UNITS = {
  en: {
    justNow: 'Just now',
    ms: 'ms',
    s: 's',
    m: 'm',
    h: 'h',
    bytes: ['B', 'KB', 'MB', 'GB', 'TB'],
  },
  ru: {
    justNow: 'Только что',
    ms: ' мс',
    s: ' с',
    m: ' м',
    h: ' ч',
    bytes: ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'],
  },
} as const;

function isRussianLocale(locale?: string): boolean {
  return Boolean(locale && locale.toLowerCase().startsWith('ru'));
}

function getNumberFormatter(locale?: string, options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = `${locale ?? '__default__'}::${options ? JSON.stringify(options) : '__plain__'}`;
  let formatter = numberFormatCache.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, options);
    numberFormatCache.set(key, formatter);
  }
  return formatter;
}

function getRelativeTimeFormatter(locale: string): Intl.RelativeTimeFormat {
  let formatter = relativeTimeFormatCache.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });
    relativeTimeFormatCache.set(locale, formatter);
  }
  return formatter;
}

function toValidDate(input: string | number | Date | null | undefined): Date | null {
  if (input === null || input === undefined || input === '') {
    return null;
  }
  const date = input instanceof Date ? input : new Date(input);
  return Number.isNaN(date.getTime()) ? null : date;
}

function getCompactDateFormatter(timeZone?: string, locale?: string): Intl.DateTimeFormat {
  const key = `${locale ?? '__default__'}::${timeZone ?? '__local__'}`;
  let formatter = compactDateFormatCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...(timeZone ? { timeZone, timeZoneName: 'short' } : {}),
    });
    compactDateFormatCache.set(key, formatter);
  }
  return formatter;
}

function getFullDateFormatter(timeZone?: string, locale?: string): Intl.DateTimeFormat {
  const key = `${locale ?? '__default__'}::${timeZone ?? '__local__'}`;
  let formatter = fullDateFormatCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'medium',
      ...(timeZone ? { timeZone, timeZoneName: 'short' } : {}),
    });
    fullDateFormatCache.set(key, formatter);
  }
  return formatter;
}

/**
 * Format a timestamp relative to `nowMs` (e.g. `Just now`, `5m ago`, `2h ago`, `3d ago`).
 */
export function formatRelativeTime(
  input: string | number | Date | null | undefined,
  nowMs = Date.now(),
  locale?: string,
): string {
  const date = toValidDate(input);
  if (!date) {
    return '—';
  }
  const diffMs = nowMs - date.getTime();
  if (diffMs < 0) {
    return formatCompactDateTime(date, undefined, locale);
  }
  if (isRussianLocale(locale)) {
    const rtf = getRelativeTimeFormatter(locale!);
    const minutes = Math.floor(diffMs / 60_000);
    if (minutes < 1) {
      return 'Только что';
    }
    if (minutes < 60) {
      return rtf.format(-minutes, 'minute');
    }
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
      return rtf.format(-hours, 'hour');
    }
    const days = Math.floor(hours / 24);
    if (days < 30) {
      return rtf.format(-days, 'day');
    }
    return formatCompactDateTime(date, undefined, locale);
  }
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) {
    return 'Just now';
  }
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  if (days < 30) {
    return `${days}d ago`;
  }
  return formatCompactDateTime(date, undefined, locale);
}

/**
 * Format a timestamp in compact scannable form (e.g. `Dec 22, 09:26`).
 */
export function formatCompactDateTime(
  input: string | number | Date | null | undefined,
  timeZone?: string,
  locale?: string,
): string {
  const date = toValidDate(input);
  if (!date) {
    return '—';
  }
  try {
    return getCompactDateFormatter(timeZone, locale).format(date);
  } catch {
    return getCompactDateFormatter(undefined, locale).format(date);
  }
}

/**
 * Format a timestamp in full human-readable form suitable for tooltips.
 */
export function formatFullDateTime(
  input: string | number | Date | null | undefined,
  timeZone?: string,
  locale?: string,
): string {
  const date = toValidDate(input);
  if (!date) {
    return '—';
  }
  try {
    return getFullDateFormatter(timeZone, locale).format(date);
  } catch {
    return getFullDateFormatter(undefined, locale).format(date);
  }
}

/**
 * Format a duration in milliseconds (e.g. `420ms`, `18s`, `2m 14s`, `1h 05m`).
 */
export function formatDuration(ms: number | null | undefined, locale?: string): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return '—';
  }
  const ru = isRussianLocale(locale);
  const units = DURATION_AND_SIZE_UNITS[ru ? 'ru' : 'en'];
  if (ms < 1000) {
    return `${Math.round(ms)}${units.ms}`;
  }
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}${units.s}`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return `${totalMinutes}${units.m} ${seconds}${units.s}`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}${units.h} ${String(minutes).padStart(2, '0')}${units.m}`;
}

/**
 * Format byte sizes (e.g. `0 B`, `199.25 KB`, `4.6 MB`, `1.25 GB`).
 */
export function formatBytes(bytes: number | null | undefined, locale?: string): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }
  const units = DURATION_AND_SIZE_UNITS[isRussianLocale(locale) ? 'ru' : 'en'].bytes;
  if (bytes === 0) {
    return `0 ${units[0]}`;
  }
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, idx);
  return `${Math.round(value * 100) / 100} ${units[idx]}`;
}

/**
 * Format a git commit SHA to compact length (default 7 chars).
 */
export function formatShortSha(sha: string | null | undefined, length = 7): string {
  if (!sha || !sha.trim()) {
    return '—';
  }
  return sha.trim().slice(0, length);
}

/**
 * Format a numeric count with locale grouping (e.g. `12,345`).
 */
export function formatNumber(
  value: number | null | undefined,
  options?: Intl.NumberFormatOptions,
  locale?: string,
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '—';
  }
  return getNumberFormatter(locale, options).format(value);
}

export interface FormatPercentOptions {
  /** Maximum fraction digits (default `1`). */
  digits?: number;
  /** When `true`, multiplies input ratio (`0.425` → `42.5%`). Default `false`. */
  isRatio?: boolean;
}

/**
 * Format a percentage value (e.g. `42%`, `42.5%`, or `isRatio: true` for `0.425` → `42.5%`).
 */
export function formatPercent(
  value: number | null | undefined,
  options?: FormatPercentOptions,
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '—';
  }
  const digits = options?.digits ?? 1;
  const pct = options?.isRatio ? value * 100 : value;
  const rounded = Number(pct.toFixed(digits));
  return `${rounded}%`;
}

export interface FormatMsOptions {
  /** When `true` (default), values `>= 1000ms` delegate to `formatDuration` (e.g. `30s`). */
  compact?: boolean;
}

/**
 * Format latency or timeout milliseconds consistently (e.g. `12.4ms`, `420ms`, `30s`, or `30,000 ms`).
 */
export function formatMs(
  ms: number | null | undefined,
  options?: FormatMsOptions,
): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return '—';
  }
  if (ms < 1000) {
    const label = ms < 100 && !Number.isInteger(ms) ? ms.toFixed(1) : String(Math.round(ms));
    return `${label}ms`;
  }
  if (options?.compact ?? true) {
    return formatDuration(ms);
  }
  return `${formatNumber(Math.round(ms))} ms`;
}

/**
 * Extract a concise, user-facing error message (including optional `.hint` on KBError-like objects).
 */
export function formatErrorMessage(
  error: unknown,
  fallback = 'Operation failed. Please try again.',
): string {
  if (typeof error === 'string' && error.trim()) {
    return error.trim();
  }
  if (error instanceof Error && error.message.trim()) {
    const maybeHint = (error as { hint?: unknown }).hint;
    if (typeof maybeHint === 'string' && maybeHint.trim()) {
      return `${error.message.trim()} ${maybeHint.trim()}`;
    }
    return error.message.trim();
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string' && msg.trim()) {
      const maybeHint = (error as { hint?: unknown }).hint;
      if (typeof maybeHint === 'string' && maybeHint.trim()) {
        return `${msg.trim()} ${maybeHint.trim()}`;
      }
      return msg.trim();
    }
  }
  return fallback;
}
