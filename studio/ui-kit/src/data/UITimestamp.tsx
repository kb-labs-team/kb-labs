import * as React from 'react';
import { UITooltip } from '../overlay/UITooltip';
import { useUIKitLocale } from '../i18n/locale-context';
import {
  formatCompactDateTime,
  formatFullDateTime,
  formatRelativeTime,
} from '../utils/formatters';

export interface UITimestampProps {
  value?: string | number | Date | null;
  mode?: 'relative' | 'compact' | 'datetime';
  timeZone?: string;
  fallback?: string;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * Standardized timestamp component with tabular numerals and full ISO/local tooltip.
 */
export function UITimestamp({
  value,
  mode = 'compact',
  timeZone,
  fallback = '—',
  className,
  style,
}: UITimestampProps) {
  const { locale } = useUIKitLocale();
  if (value === null || value === undefined || value === '') {
    return <span className={className} style={style}>{fallback}</span>;
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return <span className={className} style={style}>{fallback}</span>;
  }

  const label = mode === 'relative'
    ? formatRelativeTime(date, Date.now(), locale)
    : mode === 'datetime'
      ? formatFullDateTime(date, timeZone, locale)
      : formatCompactDateTime(date, timeZone, locale);

  const tooltip = formatFullDateTime(date, timeZone, locale);

  return (
    <UITooltip title={tooltip}>
      <time
        dateTime={date.toISOString()}
        className={className}
        style={{ fontVariantNumeric: 'tabular-nums', ...style }}
      >
        {label}
      </time>
    </UITooltip>
  );
}
