import React from 'react';
import './ops-studio.css';
import styles from './ui-primitives.module.css';

export type StatusTone = 'ok' | 'warn' | 'error' | 'neutral';

export const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

export function statusToneColor(tone: StatusTone): string {
  if (tone === 'error') { return 'var(--error)'; }
  if (tone === 'warn') { return 'var(--warning)'; }
  if (tone === 'ok') { return 'var(--success)'; }
  return 'var(--text-tertiary)';
}

export function StatusDot({
  tone,
  label,
  size = 6,
}: {
  tone: StatusTone;
  label: string;
  size?: number;
}) {
  return (
    <span
      role="status"
      aria-label={label}
      title={label}
      className={styles.dot}
      style={{
        width: size,
        height: size,
        background: statusToneColor(tone),
      }}
    />
  );
}

export function Surface({
  title,
  subtitle,
  extra,
  children,
  noPadding = false,
  style,
}: {
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  extra?: React.ReactNode;
  children: React.ReactNode;
  noPadding?: boolean;
  style?: React.CSSProperties;
}) {
  const hasHeader = Boolean(title || subtitle || extra);
  return (
    <section
      className={styles.surface}
      style={style}
    >
      {hasHeader && (
        <header className={styles.surfaceHeader}>
          <div className={styles.surfaceTitleGroup}>
            {title && (
              <h3 className={styles.surfaceTitle}>
                {title}
              </h3>
            )}
            {subtitle && (
              <span className={styles.surfaceSubtitle}>
                {subtitle}
              </span>
            )}
          </div>
          {extra && (
            <div className={styles.surfaceExtra}>
              {extra}
            </div>
          )}
        </header>
      )}
      <div className={noPadding ? styles.surfaceBodyNoPadding : styles.surfaceBody}>
        {children}
      </div>
    </section>
  );
}

export interface MetricBandItem {
  key: string;
  label: string;
  value: string;
  sub?: string;
  tone?: 'normal' | 'warn' | 'error';
  onClick?: () => void;
}

export function MetricBand({ items }: { items: MetricBandItem[] }) {
  const countClass =
    items.length === 4
      ? 'kb-ops-metric-band--4'
      : items.length === 5
        ? 'kb-ops-metric-band--5'
        : items.length === 6
          ? 'kb-ops-metric-band--6'
          : '';
  return (
    <div className={['kb-ops-metric-band', countClass].filter(Boolean).join(' ')}>
      {items.map((item) => {
        const valueColor =
          item.tone === 'error'
            ? 'var(--error)'
            : item.tone === 'warn'
              ? 'var(--warning)'
              : 'var(--text-primary)';
        const content = (
          <>
            <div className={styles.metricLabel}>
              {item.label}
            </div>
            <div
              className={styles.metricValue}
              style={{ color: valueColor }}
            >
              {item.value}
            </div>
            {item.sub && (
              <div
                className={styles.metricSub}
                title={item.sub}
              >
                {item.sub}
              </div>
            )}
          </>
        );

        if (item.onClick) {
          return (
            <button
              key={item.key}
              type="button"
              onClick={item.onClick}
              className={styles.metricButton}
            >
              {content}
            </button>
          );
        }

        return (
          <div key={item.key} className={styles.metricCell}>
            {content}
          </div>
        );
      })}
    </div>
  );
}
