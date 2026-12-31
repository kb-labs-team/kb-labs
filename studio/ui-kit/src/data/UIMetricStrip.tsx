/**
 * UIMetricStrip component — compact KPI strip with clean wrap-safe spacing on desktop
 * and a balanced 2-column grid on mobile.
 * @demoArgs {"metrics":[{"label":"requests","value":12480},{"label":"errors","value":3,"tone":"error"}]}
 */

import * as React from 'react';
import clsx from 'clsx';
import { UICard } from '../core/UICard';
import { UISkeletonMetricBand } from '../feedback/UISkeleton';
import { formatNumber } from '../utils/formatters';
import styles from './UIMetricStrip.module.css';

export type UIMetricStripTone = 'default' | 'success' | 'warning' | 'error' | 'muted';

export interface UIMetricStripItem {
  key?: string;
  label: string;
  value: React.ReactNode;
  sublabel?: React.ReactNode;
  tone?: UIMetricStripTone;
  /** Optional explicit color override (prefer semantic `tone`). */
  valueColor?: string;
  hint?: string;
}

export interface UIMetricStripProps {
  metrics: readonly UIMetricStripItem[];
  loading?: boolean;
  className?: string;
}

const TONE_CLASS: Record<UIMetricStripTone, string | undefined> = {
  default: undefined,
  success: styles.toneSuccess,
  warning: styles.toneWarning,
  error: styles.toneError,
  muted: styles.toneMuted,
};

export function UIMetricStrip({ metrics, loading, className }: UIMetricStripProps) {
  if (loading) {
    return <UISkeletonMetricBand count={metrics.length || 4} className={className} />;
  }
  const cols = Math.min(Math.max(metrics.length, 1), 6);
  const stripStyle = { '--metric-strip-cols': String(cols) } as React.CSSProperties;
  return (
    <UICard
      className={className}
      styles={{ body: { padding: '14px 20px' } }}
    >
      <div className={styles.strip} data-cols={cols} style={stripStyle}>
        {metrics.map((metric) => {
          const tone = metric.tone ?? 'default';
          const valueClass = clsx(styles.value, TONE_CLASS[tone]);
          return (
            <div key={metric.key ?? metric.label} className={styles.item} title={metric.hint}>
              <span className={styles.label}>{metric.label}</span>
              <span
                className={valueClass}
                style={metric.valueColor ? { color: metric.valueColor } : undefined}
              >
                {typeof metric.value === 'number' ? formatNumber(metric.value) : metric.value}
              </span>
              {metric.sublabel ? (
                <span className={styles.sublabel}>{metric.sublabel}</span>
              ) : null}
            </div>
          );
        })}
      </div>
    </UICard>
  );
}
