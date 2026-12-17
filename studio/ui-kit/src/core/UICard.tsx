/**
 * UICard - Shared Studio surface with an optional heading and actions.
 * @demoArgs {"title":"Gateway service","subtitle":"Process resources","children":"Healthy · 3 instances","size":"default","bordered":true,"hoverable":true,"loading":false,"status":"success"}
 */
import * as React from 'react';
import { Card as AntCard } from 'antd';
import type { CardProps as AntCardProps } from 'antd';
import clsx from 'clsx';
import styles from './UICard.module.css';
import type { UICompatibleSize } from './UISize';

export type UICardVariant = 'default' | 'success' | 'warning' | 'error' | 'info';

const statusClass: Record<UICardVariant, string | undefined> = {
  default: undefined,
  success: styles.success,
  warning: styles.warning,
  error: styles.error,
  info: styles.info,
};

export interface UICardProps extends Omit<AntCardProps, 'title' | 'bordered' | 'size'> {
  title?: React.ReactNode;
  subtitle?: string;
  extra?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
  size?: UICompatibleSize;
  bordered?: boolean;
  hoverable?: boolean;
  loading?: boolean;
  /** Semantic status indicated by the surface boundary. */
  status?: UICardVariant;
}

export function UICard({
  title,
  subtitle,
  extra,
  footer,
  children,
  size = 'default',
  bordered = true,
  hoverable = false,
  loading = false,
  status = 'default',
  className,
  ...rest
}: UICardProps) {
  const isSmall = size === 'sm' || size === 'small';
  const sizeClass = isSmall ? styles.sizeSm : size === 'lg' || size === 'large' ? styles.sizeLg : undefined;
  const cardTitle = title || subtitle ? (
    <div className={styles.titleGroup}>
      {title && (typeof title === 'string' ? <div className={styles.title}>{title}</div> : title)}
      {subtitle && <div className={styles.subtitle}>{subtitle}</div>}
    </div>
  ) : undefined;

  return (
    <AntCard
      title={cardTitle}
      extra={extra}
      size={isSmall ? 'small' : 'default'}
      variant={bordered ? 'outlined' : 'borderless'}
      hoverable={false}
      loading={loading}
      {...rest}
      className={clsx(styles.card, sizeClass, hoverable && styles.hoverable, statusClass[status], className)}
    >
      {children}
      {footer && <div className={styles.footer}>{footer}</div>}
    </AntCard>
  );
}
