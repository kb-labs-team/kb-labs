/**
 * UIPageHeader component - Standard page header
 *
 * Handles title, description, breadcrumbs, actions, back button, icon, tabs.
 * NO hardcoded colors — all via useToken().
 * @demoArgs {"title":"Gateway settings","description":"Configure authentication and access"}
 */

import * as React from 'react';
import { theme } from 'antd';
import { UIButton } from '../core/UIButton';
import { UIIcon } from '../core/UIIcon';
import { UIBreadcrumb } from '../navigation/UIBreadcrumb';
import { UIText } from '../primitives/UIText';
import styles from './UIPageHeader.module.css';

const { useToken } = theme;

export interface UIPageBreadcrumbItem {
  title: string;
  href?: string;
}

export interface UIPageHeaderProps {
  /** Page title */
  title: string | React.ReactNode;
  /** Subtitle below title */
  description?: string | React.ReactNode;
  /** @deprecated Page headers are strictly typographic; icon is intentionally ignored for cross-plugin visual uniformity. */
  icon?: React.ReactNode;
  /** Breadcrumb trail above title */
  breadcrumbs?: UIPageBreadcrumbItem[];
  /** Actions slot — right side (buttons, menus, etc.) */
  actions?: React.ReactNode;
  /** Tabs slot — rendered below divider */
  tabs?: React.ReactNode;
  /** Back button handler — renders ← button */
  onBack?: () => void;
  /** Escape hatch for custom content below description */
  children?: React.ReactNode;
}

/**
 * UIPageHeader - Standard page header for Studio and plugins
 */
export function UIPageHeader({
  title,
  description,
  breadcrumbs,
  actions,
  tabs,
  onBack,
  children,
}: UIPageHeaderProps) {
  const { token } = useToken();

  const hasTabs = !!tabs;

  return (
    <div className={[styles.root, hasTabs && styles.rootWithTabs].filter(Boolean).join(' ')}>
      {(onBack || (breadcrumbs && breadcrumbs.length > 0)) && (
        <div className={styles.metaRow}>
          {onBack && (
            <UIButton
              variant="text"
              size="small"
              aria-label="Go back"
              icon={<UIIcon name="ArrowLeftOutlined" />}
              onClick={onBack}
              className={styles.backButton}
            />
          )}
          {breadcrumbs && breadcrumbs.length > 0 && (
            <UIBreadcrumb
              items={breadcrumbs.map((item) => ({
                title: item.title,
                ...(item.href ? { href: item.href } : {}),
              }))}
            />
          )}
        </div>
      )}

      <div className={styles.titleRow}>
        <div className={styles.headingGroup}>
          <div className={styles.titleBlock}>
            {typeof title === 'string' ? (
              <h1 className={styles.title} style={{ color: token.colorTextHeading }}>
                {title}
              </h1>
            ) : (
              title
            )}
            {description && (
              <div className={styles.description}>
                {typeof description === 'string' ? (
                  <UIText color="secondary" size="sm">
                    {description}
                  </UIText>
                ) : (
                  description
                )}
              </div>
            )}
          </div>
        </div>

        {actions && <div className={styles.actions}>{actions}</div>}
      </div>

      {children && <div className={styles.children}>{children}</div>}

      {hasTabs && <div className={styles.tabsWrap}>{tabs}</div>}
    </div>
  );
}
