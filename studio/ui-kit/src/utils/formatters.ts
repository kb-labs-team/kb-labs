/**
 * @module @kb-labs/studio-ui-kit/utils/formatters
 * Shared zero-dependency formatters for Studio shell and plugin pages.
 */

const compactDateFormatCache = new Map<string, Intl.DateTimeFormat>();
const fullDateFormatCache = new Map<string, Intl.DateTimeFormat>();
const defaultNumberFormatter = new Intl.NumberFormat(undefined);

function toValidDate(input: string | number | Date | null | undefined): Date | null {
  if (input === null || input === undefined || input === '') {
    return null;
  }
  const date = input instanceof Date ? input : new Date(input);
  return Number.isNaN(date.getTime()) ? null : date;
}

function getCompactDateFormatter(timeZone?: string): Intl.DateTimeFormat {
  const key = timeZone ?? '__local__';
  let formatter = compactDateFormatCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(undefined, {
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

function getFullDateFormatter(timeZone?: string): Intl.DateTimeFormat {
  const key = timeZone ?? '__local__';
  let formatter = fullDateFormatCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(undefined, {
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
): string {
  const date = toValidDate(input);
  if (!date) {
    return '—';
  }
  const diffMs = nowMs - date.getTime();
  if (diffMs < 0) {
    return formatCompactDateTime(date);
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
  return formatCompactDateTime(date);
}

/**
 * Format a timestamp in compact scannable form (e.g. `Dec 22, 09:26`).
 */
export function formatCompactDateTime(
  input: string | number | Date | null | undefined,
  timeZone?: string,
): string {
  const date = toValidDate(input);
  if (!date) {
    return '—';
  }
  try {
    return getCompactDateFormatter(timeZone).format(date);
  } catch {
    return getCompactDateFormatter().format(date);
  }
}

/**
 * Format a timestamp in full human-readable form suitable for tooltips.
 */
export function formatFullDateTime(
  input: string | number | Date | null | undefined,
  timeZone?: string,
): string {
  const date = toValidDate(input);
  if (!date) {
    return '—';
  }
  try {
    return getFullDateFormatter(timeZone).format(date);
  } catch {
    return getFullDateFormatter().format(date);
  }
}

/**
 * Format a duration in milliseconds (e.g. `420ms`, `18s`, `2m 14s`, `1h 05m`).
 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return '—';
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${seconds}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${String(minutes).padStart(2, '0')}m`;
}

/**
 * Format byte sizes (e.g. `0 B`, `199.25 KB`, `4.6 MB`, `1.25 GB`).
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }
  if (bytes === 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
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
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '—';
  }
  if (!options) {
    return defaultNumberFormatter.format(value);
  }
  return new Intl.NumberFormat(undefined, options).format(value);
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
