import { describe, expect, it } from 'vitest';
import { COMPACT_DATE_TIME_OPTIONS, formatWorkflowDate } from '../components/shared/format-date.js';

describe('formatWorkflowDate', () => {
  const formatDate = (value: string | number | Date | null | undefined, options?: Intl.DateTimeFormatOptions) => {
    if (!value) {return '—';}
    return new Intl.DateTimeFormat('en', options).format(new Date(value));
  };

  it('formats dates with shared 24-hour compact options', () => {
    const result = formatWorkflowDate(formatDate, '2026-12-25T00:29:00.000Z', 'UTC');
    expect(result).toContain('Dec 25');
    expect(result).toContain('00:29');
    expect(result).not.toContain('AM');
    expect(result).not.toContain('PM');
    expect(COMPACT_DATE_TIME_OPTIONS.hour12).toBe(false);
  });

  it('returns an em dash for missing values', () => {
    expect(formatWorkflowDate(formatDate, undefined)).toBe('—');
    expect(formatWorkflowDate(formatDate, null)).toBe('—');
    expect(formatWorkflowDate(formatDate, '')).toBe('—');
  });

  it('falls back cleanly when given an invalid timezone', () => {
    const result = formatWorkflowDate(formatDate, '2026-12-25T00:29:00.000Z', 'Invalid/Zone');
    expect(result).not.toBe('—');
    expect(result).toContain('25');
  });
});
