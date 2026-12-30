/**
 * UIBreadcrumb component - Navigation breadcrumb trail
 *
 * Wraps Ant Design Breadcrumb with simplified API.
 * NO hardcoded colors, uses Ant Design theme.
  * @demoArgs {"items":[{"title":"Workspace"},{"title":"Gateway"},{"title":"Settings"}]}
 */

import * as React from 'react';
import { Breadcrumb as AntBreadcrumb } from 'antd';
import { useNavigate } from 'react-router-dom';
import styles from './UIBreadcrumb.module.css';

export interface UIBreadcrumbItem {
  /** Breadcrumb text */
  title: string;
  /** Optional link href */
  href?: string;
  /** Optional icon */
  icon?: React.ReactNode;
  /** Click handler (if no href) */
  onClick?: () => void;
}

export interface UIBreadcrumbProps {
  /** Breadcrumb items */
  items: UIBreadcrumbItem[];
  /** Custom separator */
  separator?: React.ReactNode;
  /** Additional CSS class */
  className?: string;
}

/**
 * UIBreadcrumb - Navigation breadcrumb
 *
 * @example
 * ```tsx
 * <UIBreadcrumb
 *   items={[
 *     { title: 'Home', href: '/' },
 *     { title: 'Workflows', href: '/workflows' },
 *     { title: 'Details' },
 *   ]}
 * />
 *
 * <UIBreadcrumb
 *   items={[
 *     { title: 'Dashboard', icon: <HomeIcon /> },
 *     { title: 'Settings', onClick: () => navigate('/settings') },
 *   ]}
 *   separator=">"
 * />
 * ```
 */
export function UIBreadcrumb({
  items,
  separator,
  className,
}: UIBreadcrumbProps) {
  const navigate = useNavigate();

  const breadcrumbItems = items.map((item) => ({
    title: item.icon ? (
      <span className={styles.itemWithIcon} title={item.title}>
        {item.icon}
        <span className={styles.itemLabel}>{item.title}</span>
      </span>
    ) : (
      <span className={styles.item} title={item.title}>
        {item.title}
      </span>
    ),
    href: item.href,
    onClick: item.href
      ? (e: React.MouseEvent) => {
          e.preventDefault();
          navigate(item.href!);
        }
      : item.onClick,
  }));

  return (
    <AntBreadcrumb
      items={breadcrumbItems}
      separator={separator}
      className={[styles.breadcrumb, className].filter(Boolean).join(' ')}
    />
  );
}
