/**
 * UIMetricBand component - Shared equal-column band for comparable metrics.
 *
 * Uses container queries matching the Studio visual guidelines:
 * 6×1 at >=960px, 3×2 at 540–959px, 2×3 at 320–539px, 1×6 below 320px.
 * No individual boxes, decorative icons, or bright success fills on normal readings.
 */

import * as React from 'react';
import styles from './UIMetricBand.module.css';

export type UIMetricBandTone = 'default' | 'warning' | 'error' | 'muted';

export interface UIMetricBandItem {
  key: string;
  label: string;
  value: React.ReactNode;
  unit?: string;
  tone?: UIMetricBandTone;
  hint?: string;
}

export interface UIMetricBandProps {
  /** Ordered list of comparable metrics */
  items: readonly UIMetricBandItem[];
  /** Additional CSS class */
  className?: string;
}

const TONE_CLASS: Record<UIMetricBandTone, string | undefined> = {
  default: undefined,
  warning: styles.toneWarning,
  error: styles.toneError,
  muted: styles.toneMuted,
};

export function UIMetricBand({ items, className }: UIMetricBandProps) {
  const cols = Math.min(Math.max(items.length, 1), 6);
  const bandStyle = { '--ui-metric-band-cols': String(cols) } as React.CSSProperties;
  return (
    <div className={[styles.container, className].filter(Boolean).join(' ')}>
      <dl className={styles.band} data-cols={cols} style={bandStyle}>
        {items.map((item) => {
          const tone = item.tone ?? 'default';
          const valueClass = [styles.valueRow, TONE_CLASS[tone]].filter(Boolean).join(' ');
          return (
            <div key={item.key} className={styles.item} title={item.hint}>
              <dt className={styles.label}>{item.label}</dt>
              <dd className={valueClass}>
                <span>{item.value}</span>
                {item.unit && <span className={styles.unit}>{item.unit}</span>}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}
