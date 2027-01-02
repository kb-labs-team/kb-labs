/**
 * UITabs component - Tabbed navigation
 *
 * Wraps Ant Design Tabs with simplified API.
 * NO hardcoded colors, uses Ant Design theme.
 *
 * syncUrl modes:
 *  - "search" — syncs with ?tab= query param (for pages at a fixed path, e.g. /)
 *  - "path"   — syncs with /:tab path segment via navigate (for pages like /settings/:tab)
  * @demoArgs {"items":[{"key":"overview","label":"Overview","children":"Service health and summary"},{"key":"routes","label":"Routes","children":"Registered gateway routes"}],"defaultActiveKey":"overview","variant":"line","size":"md"}
 */

import * as React from 'react';
import clsx from 'clsx';
import { Tabs as AntTabs } from 'antd';
import { useSearchParams, useNavigate, useParams } from 'react-router-dom';
import { toAntSize } from '../core/UISize';
import type { UICompatibleSize } from '../core/UISize';
import styles from './UITabs.module.css';

export interface UITabItem {
  /** Tab key */
  key: string;
  /** Tab label */
  label: React.ReactNode;
  /** Tab icon */
  icon?: React.ReactNode;
  /** Optional data-testid placed on the tab label wrapper */
  testId?: string;
  /** Tab content (optional when used as a controlled header-only tab strip) */
  children?: React.ReactNode;
  /** Disabled tab */
  disabled?: boolean;
  /** Closable tab */
  closable?: boolean;
  /** Custom close icon for closable tabs */
  closeIcon?: React.ReactNode;
}

export interface UITabsProps {
  /** Tab items */
  items: UITabItem[];
  /**
   * Sync active tab with URL automatically.
   * - true / "search" — uses ?tab= query param, default tab = first item (clean URL)
   * - { mode: "path", basePath } — uses /:tab path segment (e.g. "/settings")
   */
  syncUrl?: boolean | 'search' | { mode: 'path'; basePath: string };
  /** Controlled active tab key (ignored when syncUrl is set) */
  activeKey?: string;
  /** Default active tab key */
  defaultActiveKey?: string;
  /** Tab position */
  tabPosition?: 'top' | 'right' | 'bottom' | 'left';
  /** Visual treatment: underline navigation or individually framed tabs. */
  variant?: 'underline' | 'card';
  /** @deprecated Use variant="underline" | "card". */
  type?: 'line' | 'card';
  /** Tab size */
  size?: UICompatibleSize;
  /** Hide the default add (+) button when variant="card" with onEdit */
  hideAdd?: boolean;
  /** Extra content rendered in the tab bar (e.g. actions) */
  tabBarExtraContent?: React.ReactNode;
  /** Inline style overrides for the tab bar */
  tabBarStyle?: React.CSSProperties;
  /** Gap between tabs in pixels */
  tabBarGutter?: number;
  /** Change handler (called in addition to URL sync) */
  onChange?: (activeKey: string) => void;
  /** Tab edit handler (for closable tabs) */
  onEdit?: (targetKey: string, action: 'add' | 'remove') => void;
  /** Additional CSS class */
  className?: string;
  /** Additional styles */
  style?: React.CSSProperties;
}

function UITabsBase({
  items,
  activeKey,
  defaultActiveKey,
  tabPosition = 'top',
  variant,
  type,
  size = 'md',
  hideAdd,
  tabBarExtraContent,
  tabBarStyle,
  tabBarGutter,
  onChange,
  onEdit,
  className,
  style,
  hasSyncUrl,
}: UITabsProps & { hasSyncUrl?: boolean }) {
  const baseType = variant ? (variant === 'underline' ? 'line' : 'card') : (type ?? 'line');
  const tabType = baseType === 'card' && onEdit ? 'editable-card' : baseType;

  const tabItems = items.map((item) => {
    const labelContent = item.icon ? (
      <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
        {item.icon}
        <span>{item.label}</span>
      </span>
    ) : (
      item.label
    );
    return {
      key: item.key,
      label: item.testId ? (
        <span data-testid={item.testId}>{labelContent}</span>
      ) : (
        labelContent
      ),
      children: item.children,
      disabled: item.disabled,
      closable: item.closable,
      closeIcon: item.closeIcon,
    };
  });

  const handleEdit = onEdit
    ? (targetKey: string | React.MouseEvent | React.KeyboardEvent, action: 'add' | 'remove') => {
        const key = typeof targetKey === 'string' ? targetKey : '';
        onEdit(key, action);
      }
    : undefined;

  return (
    <div style={{ minWidth: 0, maxWidth: '100%' }}>
      <AntTabs
        items={tabItems}
        activeKey={activeKey}
        defaultActiveKey={hasSyncUrl ? undefined : defaultActiveKey}
        tabPosition={tabPosition}
        type={tabType}
        size={toAntSize(size)}
        hideAdd={hideAdd}
        tabBarExtraContent={tabBarExtraContent}
        tabBarStyle={tabBarStyle}
        tabBarGutter={tabBarGutter}
        onChange={onChange}
        onEdit={handleEdit}
        className={clsx(styles.tabs, className)}
        style={style}
      />
    </div>
  );
}

function UITabsWithUrlSync(props: UITabsProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const params = useParams<{ tab?: string }>();

  const defaultKey = props.items[0]?.key ?? '';
  const isSearch = props.syncUrl === true || props.syncUrl === 'search';
  const isPath = props.syncUrl && typeof props.syncUrl === 'object' && props.syncUrl.mode === 'path';

  let activeKey: string | undefined = props.activeKey;
  if (isSearch) {
    activeKey = searchParams.get('tab') ?? defaultKey;
  } else if (isPath) {
    activeKey = params.tab ?? defaultKey;
  }

  const handleChange = (key: string) => {
    if (isSearch) {
      setSearchParams((current) => {
        const next = new URLSearchParams(current);
        if (key === defaultKey) {
          next.delete('tab');
        } else {
          next.set('tab', key);
        }
        return next;
      });
    } else if (isPath && typeof props.syncUrl === 'object') {
      const path = key === defaultKey ? props.syncUrl.basePath : `${props.syncUrl.basePath}/${key}`;
      navigate(path);
    }
    props.onChange?.(key);
  };

  return <UITabsBase {...props} activeKey={activeKey} onChange={handleChange} hasSyncUrl />;
}

export function UITabs(props: UITabsProps) {
  if (props.syncUrl) {
    return <UITabsWithUrlSync {...props} />;
  }
  return <UITabsBase {...props} />;
}
