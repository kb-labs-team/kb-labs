/**
 * UIMetricStrip component — compact KPI strip with hairline dividers on desktop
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
  return (
    <UICard
      className={className}
      styles={{ body: { padding: '18px 24px' } }}
    >
      <div className={styles.strip}>
        {metrics.map((metric, i) => {
          const tone = metric.tone ?? 'default';
          const valueClass = clsx(styles.value, TONE_CLASS[tone]);
          return (
            <div key={metric.key ?? metric.label} className={styles.item} title={metric.hint}>
              {i > 0 && <span className={styles.divider} aria-hidden="true" />}
              <div className={styles.metric}>
                <span
                  className={valueClass}
                  style={metric.valueColor ? { color: metric.valueColor } : undefined}
                >
                  {typeof metric.value === 'number' ? formatNumber(metric.value) : metric.value}
                </span>
                <span className={styles.label}>{metric.label}</span>
              </div>
            </div>
          );
        })}
      </div>
    </UICard>
  );
}
