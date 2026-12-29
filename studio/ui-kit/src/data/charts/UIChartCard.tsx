import * as React from 'react';
import { UICard } from '../../core/UICard';
import { UISkeletonChart } from '../../feedback/UISkeleton';
import { UIEmptyState } from '../../feedback/UIEmptyState';
import { UISegmented } from '../../navigation/UISegmented';

export interface UIChartCardRangeOption {
  label: string;
  value: string;
}

export interface UIChartCardProps {
  title: string;
  subtitle?: string;
  range?: string;
  rangeOptions?: UIChartCardRangeOption[];
  onRangeChange?: (value: string) => void;
  extra?: React.ReactNode;
  loading?: boolean;
  empty?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
  height?: number;
  footer?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * Standardized chart card wrapper for Studio and plugin dashboards.
 * Provides consistent header, optional time-range segmented switcher,
 * loading skeleton, empty state, and hairline footer slot.
 */
export function UIChartCard({
  title,
  subtitle,
  range,
  rangeOptions,
  onRangeChange,
  extra,
  loading = false,
  empty = false,
  emptyTitle = 'No chart data',
  emptyDescription = 'Data will appear here once recorded.',
  height = 240,
  footer,
  children,
  className,
  style,
}: UIChartCardProps) {
  const headerExtra = (rangeOptions?.length || extra) ? (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      {rangeOptions && rangeOptions.length > 0 && (
        <UISegmented
          size="small"
          value={range}
          options={rangeOptions}
          onChange={(val) => onRangeChange?.(String(val))}
        />
      )}
      {extra}
    </div>
  ) : undefined;

  return (
    <UICard
      title={
        subtitle ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span>{title}</span>
            <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--text-tertiary)' }}>
              {subtitle}
            </span>
          </div>
        ) : (
          title
        )
      }
      extra={headerExtra}
      className={className}
      style={style}
    >
      <div style={{ minHeight: height, display: 'flex', flexDirection: 'column', justifyContent: empty || loading ? 'center' : 'stretch' }}>
        {loading ? (
          <UISkeletonChart height={height} label={`Loading ${title}`} />
        ) : empty ? (
          <UIEmptyState title={emptyTitle} description={emptyDescription} />
        ) : (
          children
        )}
      </div>
      {footer && (
        <div
          style={{
            marginTop: 12,
            paddingTop: 12,
            borderTop: '1px solid var(--border-hairline, var(--border-primary))',
            fontSize: 12,
            color: 'var(--text-secondary)',
          }}
        >
          {footer}
        </div>
      )}
    </UICard>
  );
}
