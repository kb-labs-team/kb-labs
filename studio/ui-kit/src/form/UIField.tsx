import * as React from 'react';
import styles from './UIField.module.css';

export interface UIFieldProps {
  label: React.ReactNode;
  htmlFor?: string;
  required?: boolean;
  hint?: React.ReactNode;
  error?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * Standardized form field wrapper: label + control + quiet hint + semantic error.
 */
export function UIField({
  label,
  htmlFor,
  required = false,
  hint,
  error,
  children,
  className,
  style,
}: UIFieldProps) {
  return (
    <div className={className ? `${styles.field} ${className}` : styles.field} style={style}>
      <label className={styles.label} htmlFor={htmlFor} data-required={required ? 'true' : undefined}>
        {label}
      </label>
      <div className={styles.control}>{children}</div>
      {error ? (
        <p className={styles.error} role="alert">{error}</p>
      ) : hint ? (
        <p className={styles.hint}>{hint}</p>
      ) : null}
    </div>
  );
}
