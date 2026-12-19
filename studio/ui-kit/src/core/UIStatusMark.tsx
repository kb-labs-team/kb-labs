/**
 * UIStatusMark component - Quiet semantic status indicator (small dot + subdued text).
 *
 * Keeps healthy status calm instead of shouting with saturated badges.
 * @demoArgs {"tone":"success","label":"healthy"}
 */

import * as React from 'react';
import styles from './UIStatusMark.module.css';

export type UIStatusMarkTone = 'success' | 'warning' | 'error' | 'info' | 'default';

export interface UIStatusMarkProps {
  /** Semantic tone driving the indicator dot and alert text emphasis */
  tone?: UIStatusMarkTone;
  /** Optional visible text label; omit for a dot-only indicator (provide ariaLabel) */
  label?: React.ReactNode;
  /** Render text in muted tertiary tone */
  muted?: boolean;
  /** Accessible title tooltip */
  title?: string;
  /** Accessible label for dot-only marks */
  ariaLabel?: string;
  /** Additional CSS class */
  className?: string;
}

const DOT_CLASS: Record<UIStatusMarkTone, string | undefined> = {
  success: styles.dotSuccess,
  warning: styles.dotWarning,
  error: styles.dotError,
  info: styles.dotInfo,
  default: undefined,
};

const LABEL_CLASS: Record<UIStatusMarkTone, string | undefined> = {
  success: undefined,
  warning: styles.labelWarning,
  error: styles.labelError,
  info: undefined,
  default: undefined,
};

export function UIStatusMark({
  tone = 'default',
  label,
  muted = false,
  title,
  ariaLabel,
  className,
}: UIStatusMarkProps) {
  const hasLabel = label !== undefined && label !== null && label !== false;
  const rootClassName = [
    styles.mark,
    !hasLabel && styles.dotOnly,
    muted ? styles.labelMuted : LABEL_CLASS[tone],
    className,
  ].filter(Boolean).join(' ');
  const dotClassName = [styles.dot, DOT_CLASS[tone]].filter(Boolean).join(' ');

  return (
    <span
      className={rootClassName}
      title={title}
      aria-label={ariaLabel}
      role={ariaLabel && !hasLabel ? 'img' : undefined}
    >
      <span className={dotClassName} aria-hidden="true" />
      {hasLabel && <span>{label}</span>}
    </span>
  );
}
