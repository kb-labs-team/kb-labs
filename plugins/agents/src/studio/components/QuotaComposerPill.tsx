import React from 'react';
import type { CallerQuotaStatus } from '@kb-labs/sdk';
import { UIIcon, usePluginI18n, useUITheme } from '@kb-labs/sdk/studio';
import {
  formatMetricValue,
  formatResourceLabel,
  selectApproachingOwnItem,
} from '../quota-display.js';
import styles from './QuotaComposerPill.module.css';

export interface QuotaComposerPillProps {
  status: CallerQuotaStatus | null | undefined;
}

export function QuotaComposerPill({ status }: QuotaComposerPillProps) {
  const { token } = useUITheme();
  const { t, locale } = usePluginI18n('@kb-labs/agents');

  if (!status) {
    return null;
  }

  const ownItem = selectApproachingOwnItem(status);
  const parentHealth = status.parentHealth;
  const parentAlert = parentHealth === 'approaching' || parentHealth === 'exhausted';

  // Render ZERO chrome when caller utilization < 80% and ancestor pool is healthy.
  if (!ownItem && !parentAlert) {
    return null;
  }

  if (ownItem) {
    const resourceLabel = formatResourceLabel(ownItem.resource, ownItem.metric, t);
    const remaining = formatMetricValue(ownItem.metric, ownItem.available, locale, t);
    const pct = Math.min(100, Math.max(0, Math.round(ownItem.percentUsed)));
    const label = t(
      'quota.pill.ownApproaching',
      { resource: resourceLabel, remaining, pct },
      `${resourceLabel}: ${remaining} left (${pct}%)`,
    );

    return (
      <div className={styles.wrapper}>
        <div
          role="status"
          aria-live="polite"
          className={styles.pill}
          style={{
            background: token.colorWarningBg,
            borderColor: token.colorWarningBorder,
            color: token.colorText,
          }}
        >
          <UIIcon
            name="alert-circle"
            className={styles.icon}
            style={{ color: token.colorWarning }}
          />
          <span className={styles.text}>
            <span className={styles.numeric}>{label}</span>
          </span>
        </div>
      </div>
    );
  }

  // Ancestor pool is approaching or exhausted — strictly redacted qualitative copy (zero company USD).
  const isExhausted = parentHealth === 'exhausted';
  const ancestorLabel = isExhausted
    ? t('quota.pill.parentExhausted', undefined, 'Project/Org limit reached')
    : t('quota.pill.parentApproaching', undefined, 'Project/Org limit approaching');

  return (
    <div className={styles.wrapper}>
      <div
        role="status"
        aria-live="polite"
        className={styles.pill}
        style={{
          background: token.colorWarningBg,
          borderColor: token.colorWarningBorder,
          color: token.colorText,
        }}
      >
        <UIIcon
          name="alert-circle"
          className={styles.icon}
          style={{ color: token.colorWarning }}
        />
        <span className={styles.text}>{ancestorLabel}</span>
      </div>
    </div>
  );
}
