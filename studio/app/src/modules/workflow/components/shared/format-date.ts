/**
 * Shared compact date/time formatting options for Workflow Studio views.
 * Matches `@kb-labs/studio-ui-kit` `UITimestamp` (`mode="compact"`) so Projects
 * and Workflows render identical locale-aware 24-hour timestamps.
 */

import type { UseFormattersReturn } from '@kb-labs/studio-hooks';

export const COMPACT_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
};

export function formatWorkflowDate(
  formatDate: UseFormattersReturn['formatDate'],
  value: string | number | Date | null | undefined,
  timeZone?: string,
): string {
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  if (!timeZone) {
    return formatDate(value, COMPACT_DATE_TIME_OPTIONS);
  }
  try {
    return formatDate(value, {
      ...COMPACT_DATE_TIME_OPTIONS,
      timeZone,
      timeZoneName: 'short',
    });
  } catch {
    return formatDate(value, COMPACT_DATE_TIME_OPTIONS);
  }
}
