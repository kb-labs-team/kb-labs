import React from 'react';
import './ops-studio.css';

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
      style={{
        display: 'inline-block',
        flexShrink: 0,
        width: size,
        height: size,
        borderRadius: '50%',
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
      style={{
        background: 'var(--bg-secondary)',
        border: '1px solid var(--border-primary)',
        borderRadius: 8,
        overflow: 'hidden',
        ...style,
      }}
    >
      {hasHeader && (
        <header
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            padding: '12px 16px',
            borderBottom: '1px solid var(--border-primary)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flexWrap: 'wrap' }}>
            {title && (
              <h3
                style={{
                  margin: 0,
                  fontSize: 15,
                  lineHeight: '22px',
                  fontWeight: 600,
                  color: 'var(--text-primary)',
                }}
              >
                {title}
              </h3>
            )}
            {subtitle && (
              <span style={{ fontSize: 12, lineHeight: '18px', color: 'var(--text-secondary)' }}>
                {subtitle}
              </span>
            )}
          </div>
          {extra && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              {extra}
            </div>
          )}
        </header>
      )}
      <div style={{ padding: noPadding ? 0 : 16 }}>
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
            <div style={{ fontSize: 12, lineHeight: '18px', color: 'var(--text-secondary)', marginBottom: 4 }}>
              {item.label}
            </div>
            <div
              style={{
                fontSize: 20,
                lineHeight: '28px',
                fontWeight: 500,
                fontVariantNumeric: 'tabular-nums',
                color: valueColor,
              }}
            >
              {item.value}
            </div>
            {item.sub && (
              <div
                style={{
                  fontSize: 12,
                  lineHeight: '18px',
                  color: 'var(--text-tertiary)',
                  fontVariantNumeric: 'tabular-nums',
                  marginTop: 2,
                  overflowWrap: 'anywhere',
                }}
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
              style={{
                all: 'unset',
                display: 'block',
                minWidth: 0,
                cursor: 'pointer',
                borderRadius: 6,
                textAlign: 'left',
              }}
            >
              {content}
            </button>
          );
        }

        return (
          <div key={item.key} style={{ minWidth: 0 }}>
            {content}
          </div>
        );
      })}
    </div>
  );
}
