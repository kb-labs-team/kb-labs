import * as React from 'react';
import { useLocale } from './locale-context.js';

export interface UseFormattersReturn {
  locale: string;
  formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
  formatDate: (value: string | number | Date | null | undefined, options?: Intl.DateTimeFormatOptions) => string;
  formatRelativeTime: (value: string | number | Date | null | undefined, nowMs?: number) => string;
  compareText: (a: string, b: string) => number;
}

const numberCache = new Map<string, Intl.NumberFormat>();
const dateCache = new Map<string, Intl.DateTimeFormat>();
const relCache = new Map<string, Intl.RelativeTimeFormat>();
const collatorCache = new Map<string, Intl.Collator>();

function toDate(input: string | number | Date | null | undefined): Date | null {
  if (input === null || input === undefined || input === '') { return null; }
  const date = input instanceof Date ? input : new Date(input);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Locale-aware `Intl` formatters independent of ambient OS locale or `dayjs`.
 * Cache keys always include `(locale, options)` so live switches update immediately.
 */
export function useFormatters(): UseFormattersReturn {
  const { locale } = useLocale();

  return React.useMemo<UseFormattersReturn>(() => {
    const formatNumber = (value: number, options?: Intl.NumberFormatOptions): string => {
      if (!Number.isFinite(value)) { return '—'; }
      const key = `${locale}::${JSON.stringify(options ?? {})}`;
      let fmt = numberCache.get(key);
      if (!fmt) {
        fmt = new Intl.NumberFormat(locale, options);
        numberCache.set(key, fmt);
      }
      return fmt.format(value);
    };

    const formatDate = (
      value: string | number | Date | null | undefined,
      options?: Intl.DateTimeFormatOptions,
    ): string => {
      const date = toDate(value);
      if (!date) { return '—'; }
      const opts = options ?? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
      const key = `${locale}::${JSON.stringify(opts)}`;
      let fmt = dateCache.get(key);
      if (!fmt) {
        fmt = new Intl.DateTimeFormat(locale, opts);
        dateCache.set(key, fmt);
      }
      return fmt.format(date);
    };

    const formatRelativeTime = (
      value: string | number | Date | null | undefined,
      nowMs = Date.now(),
    ): string => {
      const date = toDate(value);
      if (!date) { return '—'; }
      let rtf = relCache.get(locale);
      if (!rtf) {
        rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });
        relCache.set(locale, rtf);
      }
      const diffSec = Math.round((date.getTime() - nowMs) / 1000);
      const absSec = Math.abs(diffSec);
      if (absSec < 60) { return rtf.format(diffSec, 'second'); }
      const diffMin = Math.round(diffSec / 60);
      if (Math.abs(diffMin) < 60) { return rtf.format(diffMin, 'minute'); }
      const diffHours = Math.round(diffMin / 60);
      if (Math.abs(diffHours) < 24) { return rtf.format(diffHours, 'hour'); }
      const diffDays = Math.round(diffHours / 24);
      if (Math.abs(diffDays) < 30) { return rtf.format(diffDays, 'day'); }
      return formatDate(date);
    };

    const compareText = (a: string, b: string): number => {
      let collator = collatorCache.get(locale);
      if (!collator) {
        collator = new Intl.Collator(locale, { sensitivity: 'base' });
        collatorCache.set(locale, collator);
      }
      return collator.compare(a, b);
    };

    return { locale, formatNumber, formatDate, formatRelativeTime, compareText };
  }, [locale]);
}
