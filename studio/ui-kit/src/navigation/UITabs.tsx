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
import { Tabs as AntTabs } from 'antd';
import { useSearchParams, useNavigate, useParams } from 'react-router-dom';
import { toAntSize } from '../core/UISize';
import type { UICompatibleSize } from '../core/UISize';

export interface UITabItem {
  /** Tab key */
  key: string;
  /** Tab label */
  label: React.ReactNode;
  /** Tab icon */
  icon?: React.ReactNode;
  /** Optional data-testid placed on the tab label wrapper */
  testId?: string;
  /** Tab content */
  children: React.ReactNode;
  /** Disabled tab */
  disabled?: boolean;
  /** Closable tab */
  closable?: boolean;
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
  /** Change handler (called in addition to URL sync) */
  onChange?: (activeKey: string) => void;
  /** Tab edit handler (for closable tabs) */
  onEdit?: (targetKey: string, action: 'add' | 'remove') => void;
  /** Additional CSS class */
  className?: string;
  /** Additional styles */
  style?: React.CSSProperties;
}

function UITabsInner({
  items,
  syncUrl,
  activeKey: controlledActiveKey,
  defaultActiveKey,
  tabPosition = 'top',
  variant,
  type,
  size = 'md',
  onChange,
  onEdit,
  className,
  style,
}: UITabsProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const params = useParams<{ tab?: string }>();

  const defaultKey = items[0]?.key ?? '';
  const tabType = variant ? (variant === 'underline' ? 'line' : 'card') : (type ?? 'line');

  let activeKey: string | undefined = controlledActiveKey;

  const isSearch = syncUrl === true || syncUrl === 'search';
  const isPath = syncUrl && typeof syncUrl === 'object' && syncUrl.mode === 'path';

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
    } else if (isPath && typeof syncUrl === 'object') {
      const path = key === defaultKey ? syncUrl.basePath : `${syncUrl.basePath}/${key}`;
      navigate(path);
    }
    onChange?.(key);
  };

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
        defaultActiveKey={syncUrl ? undefined : defaultActiveKey}
        tabPosition={tabPosition}
        type={tabType}
        size={toAntSize(size)}
        onChange={handleChange}
        onEdit={handleEdit}
        className={className}
        style={style}
      />
    </div>
  );
}

export function UITabs(props: UITabsProps) {
  return <UITabsInner {...props} />;
}
