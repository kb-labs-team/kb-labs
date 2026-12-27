/**
 * @module @kb-labs/studio-app/components/page-header
 * Page header component with title, description, and optional actions
 */

import * as React from 'react';
import { UITitle, UITypographyText } from '@kb-labs/studio-ui-kit';
import type { ReactNode } from 'react';
import styles from './page-header.module.css';

export interface PageHeaderProps {
  title: string;
  description?: string;
  actions?: ReactNode;
  breadcrumbs?: ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

export function PageHeader({
  title,
  description,
  actions,
  breadcrumbs,
  className,
  style,
}: PageHeaderProps): React.ReactElement {
  return (
    <div className={className ? `${styles.header} ${className}` : styles.header} style={style}>
      {breadcrumbs && <div className={styles.breadcrumbs}>{breadcrumbs}</div>}
      <div className={styles.row}>
        <div className={styles.titleBlock}>
          <UITitle
            level={1}
            className={`typo-page-title ${description ? styles.titleWithDescription : styles.title}`}
          >
            {title}
          </UITitle>
          {description && (
            <UITypographyText className={`typo-description ${styles.description}`}>
              {description}
            </UITypographyText>
          )}
        </div>
        {actions && <div className={styles.actions}>{actions}</div>}
      </div>
    </div>
  );
}
