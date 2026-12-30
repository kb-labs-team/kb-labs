import * as React from 'react';
import { useHostBridge, useLocale } from '@kb-labs/studio-hooks';
import { UIButton, UIDropdown, UIIcon, UIInput, UITooltip, type UIMenuProps } from '@kb-labs/studio-ui-kit';
import { KBNotificationBell, type KBNotificationBellProps } from './kb-notification-bell';
import styles from './kb-sidebar.module.css';
import { readNavigationHistory, writeNavigationHistory } from '../../utils/navigation-history';

export interface NavigationItem {
  key: string;
  label: string;
  shortLabel?: string;
  icon?: React.ReactNode;
  path?: string;
  children?: NavigationItem[];
  type?: 'group' | 'divider';
  collapsible?: boolean;
  actions?: UIMenuProps['items'];
  attentionLabel?: string;
  /** True when the user pinned this app to the rail / mobile bottom bar. */
  pinned?: boolean;
}

export function PluginMonogram({ label }: { label: string }) {
  const initial = label.trim().charAt(0).toUpperCase() || '?';
  return (
    <span className={styles.pluginMonogram} aria-hidden="true">
      {initial}
    </span>
  );
}

export interface KBSidebarProps {
  items: NavigationItem[];
  collapsed?: boolean;
  onCollapse?: (collapsed: boolean) => void;
  width?: number;
  collapsedWidth?: number;
  currentPath?: string;
  currentUrl?: string;
  scope?: string;
  onNavigate?: (path: string) => void;
  onLogout?: () => void;
  profileMenuItems?: UIMenuProps['items'];
  userAvatar?: string;
  userName?: string;
  onOpenSearch?: () => void;
  onOpenShortcuts?: () => void;
  projectSelector?: (collapsed: boolean) => React.ReactNode;
  mobileProjectSelector?: () => React.ReactNode;
  barProjectSelector?: () => React.ReactNode;
  contextPanel?: React.ReactNode;
  renderContextPanel?: (closeOverlay: () => void) => React.ReactNode;
  hasContextPanel?: boolean;
  contextKey?: string;
  /** Render the secondary panel as a floating overlay beside the docked rail (tablet mode). */
  overlayPanel?: boolean;
  /** Hide built-in collapse/expand buttons because the host renders a fixed toggle in TopBar. */
  externalPanelToggle?: boolean;
  expandedKeys?: string[];
  onExpandedChange?: (keys: string[]) => void;
  /** Reorder pinned apps by key (used by mobile DnD pinned tiles). */
  onReorderPinned?: (nextPinnedKeys: string[]) => void;
  panelFooter?: React.ReactNode;
  filterThreshold?: number;
  notifications?: KBNotificationBellProps['notifications'];
  pendingRequests?: KBNotificationBellProps['pendingRequests'];
  unreadNotificationsCount?: number;
  onMarkNotificationAsRead?: KBNotificationBellProps['onMarkAsRead'];
  onMarkAllNotificationsAsRead?: KBNotificationBellProps['onMarkAllAsRead'];
  onClearAllNotifications?: KBNotificationBellProps['onClearAll'];
  onClearNotification?: KBNotificationBellProps['onClearNotification'];
  onNotificationClick?: KBNotificationBellProps['onNotificationClick'];
}

const railIconNames: Record<string, string> = {
  home: 'panels-top-left',
  plugins: 'store',
  apps: 'blocks',
  workflows: 'workflow',
  observability: 'audio-lines',
  admin: 'shield-check',
  settings: 'settings-2',
};

export function RailIcon({ item }: { item: NavigationItem }) {
  if (item.icon) return <>{item.icon}</>;
  const iconName = railIconNames[item.key] ?? 'circle-gauge';
  return <UIIcon name={iconName} size="base" />;
}

export function firstPath(item: NavigationItem): string | undefined {
  if (item.path) return item.path;
  for (const child of item.children ?? []) {
    const path = firstPath(child);
    if (path) return path;
  }
}

export function findItem(items: NavigationItem[], key?: string): NavigationItem | undefined {
  for (const item of items) {
    if (item.key === key) { return item; }
    const child = findItem(item.children ?? [], key);
    if (child) { return child; }
  }
}

export function containsItem(item: NavigationItem, key?: string): boolean {
  return Boolean(findItem([item], key));
}

export function findCurrent(items: NavigationItem[], path?: string): NavigationItem[] {
  if (!path) { return []; }
  let best: NavigationItem[] = [];
  let length = -1;
  const visit = (entries: NavigationItem[], parents: NavigationItem[]) => {
    for (const item of entries) {
      const match = item.path && (path === item.path || (item.path !== '/' && path.startsWith(item.path + '/')));
      if (match && item.path!.length > length) {
        best = [...parents, item];
        length = item.path!.length;
      }
      if (item.children) { visit(item.children, [...parents, item]); }
    }
  };
  visit(items, []);
  return best;
}

export function countApps(entries: NavigationItem[]): number {
  let total = 0;
  for (const item of entries) {
    if (item.type === 'divider') { continue; }
    if (item.type === 'group' && !item.collapsible) {
      total += countApps(item.children ?? []);
    } else {
      total += 1;
    }
  }
  return total;
}

export function shouldAutoCollapsePanel({
  items,
  currentPath,
  contextKey,
  hasContextPanel,
}: {
  items: NavigationItem[];
  currentPath?: string;
  contextKey?: string;
  hasContextPanel?: boolean;
}): boolean {
  if (hasContextPanel) { return false; }
  const current = findCurrent(items, currentPath);
  const section = findItem(items, contextKey) ?? current[0] ?? items[0];
  if (!section || section.key === 'apps') { return false; }
  const entries = section.children ?? (section.path ? [section] : []);
  return entries.length <= 1;
}

export function sectionHasPanel(args: {
  items: NavigationItem[];
  currentPath?: string;
  contextKey?: string;
  hasContextPanel?: boolean;
}): boolean {
  return !shouldAutoCollapsePanel(args);
}

function itemHasPanel(item: NavigationItem): boolean {
  return item.key === 'apps' || item.key === 'plugins' || (item.children?.length ?? 0) > 1;
}

export function filterApps(entries: NavigationItem[], rawQuery: string): NavigationItem[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) { return entries; }

  const result: NavigationItem[] = [];
  for (const item of entries) {
    if (item.type === 'divider') { continue; }
    if (item.type === 'group' && !item.collapsible) {
      const children = filterApps(item.children ?? [], query);
      if (children.length > 0) {
        result.push({ ...item, children });
      }
      continue;
    }
    const labelMatches = item.label.toLowerCase().includes(query)
      || Boolean(item.shortLabel?.toLowerCase().includes(query));
    if (labelMatches) {
      result.push(item);
      continue;
    }
    if (item.children?.length) {
      const matchingChildren = item.children.filter((child) =>
        child.label.toLowerCase().includes(query)
        || Boolean(child.shortLabel?.toLowerCase().includes(query)),
      );
      if (matchingChildren.length > 0) {
        result.push({ ...item, children: matchingChildren });
      }
    }
  }
  return result;
}

export function KBSidebar({
  items, collapsed: controlledCollapsed, onCollapse, width = 272, collapsedWidth = 52,
  currentPath, currentUrl, scope, onNavigate, onLogout, profileMenuItems, userAvatar, userName: userNameProp,
  onOpenSearch, onOpenShortcuts, projectSelector, contextPanel, renderContextPanel, contextKey, overlayPanel = false,
  externalPanelToggle = false,
  expandedKeys = [], onExpandedChange, panelFooter, filterThreshold = 8,
  notifications = [], pendingRequests,
  unreadNotificationsCount = 0, onMarkNotificationAsRead, onMarkAllNotificationsAsRead,
  onClearAllNotifications, onClearNotification, onNotificationClick,
}: KBSidebarProps) {
  const [internalCollapsed, setInternalCollapsed] = React.useState(false);
  const [profileOpen, setProfileOpen] = React.useState(false);
  const [helpOpen, setHelpOpen] = React.useState(false);

  React.useEffect(() => {
    if (!profileOpen && !helpOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setProfileOpen(false);
        setHelpOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [profileOpen, helpOpen]);
  const [sectionOverride, setSectionOverride] = React.useState<{ key: string; url?: string }>();
  const [filterQuery, setFilterQuery] = React.useState('');
  const [openActionsKey, setOpenActionsKey] = React.useState<string>();
  const [suppressedRailTooltipKey, setSuppressedRailTooltipKey] = React.useState<string>();
  const hostBridge = useHostBridge();
  const { t } = useLocale();
  const userName = userNameProp ?? t('shell.user', undefined, 'User');
  const collapsed = controlledCollapsed ?? internalCollapsed;
  const setCollapsed = (value: boolean) => {
    if (controlledCollapsed === undefined) { setInternalCollapsed(value); }
    onCollapse?.(value);
  };

  const current = React.useMemo(() => findCurrent(items, currentPath), [items, currentPath]);
  const railItems = items.filter(item => item.key !== 'admin' && item.key !== 'settings');
  const coreRailItems = railItems.filter(item => !item.pinned && item.key !== 'apps');
  const appRailItems = railItems.filter(item => Boolean(item.pinned) || item.key === 'apps');
  const settingsItems = items.filter(item => item.key === 'admin' || item.key === 'settings');
  const currentLeaf = current[current.length - 1];
  const selectedUrl = currentUrl ?? currentPath;
  const override = sectionOverride?.url === selectedUrl ? sectionOverride?.key : undefined;
  const section = findItem(items, override ?? contextKey) ?? current[0] ?? items[0];
  const panelTitle = section?.label ?? '';
  const activeRailKey = section?.key;
  const isAppsPanel = activeRailKey === 'apps';
  const rawPanelEntries = React.useMemo(
    () => section?.children ?? (section?.path ? [section] : []),
    [section],
  );
  const totalApps = React.useMemo(
    () => (isAppsPanel ? countApps(rawPanelEntries) : 0),
    [isAppsPanel, rawPanelEntries],
  );
  const showFilter = isAppsPanel && totalApps > filterThreshold;
  const normalizedFilter = showFilter ? filterQuery.trim() : '';
  const panelEntries = React.useMemo(
    () => (normalizedFilter ? filterApps(rawPanelEntries, normalizedFilter) : rawPanelEntries),
    [normalizedFilter, rawPanelEntries],
  );

  React.useEffect(() => {
    if (!isAppsPanel && filterQuery) {
      setFilterQuery('');
    }
  }, [isAppsPanel, filterQuery]);

  const expandedSet = React.useMemo(() => new Set(expandedKeys), [expandedKeys]);
  const toggleExpanded = (key: string) => {
    const next = expandedSet.has(key)
      ? expandedKeys.filter(existing => existing !== key)
      : [...expandedKeys, key];
    onExpandedChange?.(next);
  };

  // Remember only previously matched destinations, never a hidden or revoked entry.
  const history = React.useRef(new Map<string, { key: string; url: string }>());
  React.useEffect(() => {
    if (selectedUrl && currentLeaf && current[0]?.key === activeRailKey) {
      const destination = { key: currentLeaf.key, url: selectedUrl };
      history.current.set(JSON.stringify([scope, activeRailKey]), destination);
      if (activeRailKey) { writeNavigationHistory(undefined, scope, activeRailKey, destination); }
    }
  }, [scope, activeRailKey, current, currentLeaf, selectedUrl]);

  const closeOverlay = React.useCallback(() => {
    if (overlayPanel) {
      setCollapsed(true);
    }
  }, [overlayPanel]);

  const prevPathRef = React.useRef(currentPath);
  React.useEffect(() => {
    if (prevPathRef.current !== currentPath) {
      prevPathRef.current = currentPath;
      if (overlayPanel && !collapsed) {
        setCollapsed(true);
      }
    }
  }, [overlayPanel, currentPath, collapsed]);

  const navigateWithOverlay = React.useCallback(
    (path: string) => {
      onNavigate?.(path);
      if (overlayPanel) {
        setCollapsed(true);
      }
    },
    [onNavigate, overlayPanel],
  );

  React.useEffect(() => {
    if (!overlayPanel || collapsed) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setCollapsed(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [overlayPanel, collapsed]);

  const resolvedContextPanel = renderContextPanel ? renderContextPanel(closeOverlay) : contextPanel;

  const selectRail = (item: NavigationItem) => {
    if (item.key === 'apps') {
      if (override === 'apps' && !collapsed) {
        setSectionOverride(undefined);
        if (!current[0] || !itemHasPanel(current[0])) {
          setCollapsed(true);
        }
        return;
      }
      if (current[0]?.key === 'apps' && !override) {
        setCollapsed(!collapsed);
        return;
      }
      setSectionOverride({ key: item.key, url: selectedUrl });
      if (collapsed) { setCollapsed(false); }
      return;
    }
    const isHomeSubroute = item.key === 'home' && activeRailKey === 'home' && Boolean(currentPath && currentPath !== '/');
    if (activeRailKey === item.key && !override && !isHomeSubroute) {
      if (itemHasPanel(item) || Boolean(resolvedContextPanel)) {
        setCollapsed(!collapsed);
      }
      return;
    }
    setSectionOverride(undefined);
    const previous = isHomeSubroute
      ? undefined
      : (history.current.get(JSON.stringify([scope, item.key])) ?? readNavigationHistory(undefined, scope, item.key));
    const match = previous && findCurrent([item], previous.url.split(/[?#]/)[0]);
    const path = isHomeSubroute
      ? '/'
      : (previous && match?.at(-1)?.key === previous.key ? previous.url : firstPath(item));
    if (path && path !== selectedUrl) onNavigate?.(path);
    if (!overlayPanel) {
      setCollapsed(!itemHasPanel(item));
    } else {
      if (item.children?.length && !isHomeSubroute) {
        setCollapsed(false);
      } else {
        setCollapsed(true);
      }
    }
  };

  const railButton = (item: NavigationItem) => {
    const tooltipTitle = item.attentionLabel
      ? `${item.label} — ${item.attentionLabel}`
      : item.label;
    return (
      <UITooltip
        key={item.key}
        title={tooltipTitle}
        placement="right"
        trigger={['hover', 'focus']}
        open={suppressedRailTooltipKey === item.key ? false : undefined}
      >
        <UIButton variant="text" htmlType="button" role="menuitem" aria-label={item.label}
          aria-current={containsItem(item, activeRailKey) ? 'page' : undefined}
          aria-description={item.attentionLabel}
          className={[styles.railButton, containsItem(item, activeRailKey) && styles.railButtonActive].filter(Boolean).join(' ')}
          onMouseEnter={() => {
            setSuppressedRailTooltipKey((prev) => (prev === item.key ? undefined : prev));
          }}
          onMouseDown={() => {
            setSuppressedRailTooltipKey(item.key);
          }}
          onClick={() => {
            setSuppressedRailTooltipKey(item.key);
            selectRail(item);
          }}
          onBlur={() => {
            setSuppressedRailTooltipKey((prev) => (prev === item.key ? undefined : prev));
          }}>
          <RailIcon item={item} />
          {item.attentionLabel && <span className={styles.attentionIndicator} aria-hidden="true" />}
        </UIButton>
      </UITooltip>
    );
  };

  const renderActionsButton = (item: NavigationItem) => {
    if (!item.actions?.length) { return null; }
    const isOpen = openActionsKey === item.key;
    return (
      <UIDropdown
        menu={{ items: item.actions }}
        placement="bottomRight"
        trigger={['click']}
        open={isOpen}
        onOpenChange={(open) => setOpenActionsKey(open ? item.key : undefined)}
      >
        <UITooltip title={t('shell.moreActionsFor', { label: item.label }, 'More actions for {label}')}>
          <button
            type="button"
            className={[styles.rowActionsButton, isOpen && styles.rowActionsButtonOpen].filter(Boolean).join(' ')}
            aria-label={t('shell.moreActionsFor', { label: item.label }, 'More actions for {label}')}
            onClick={(event) => event.stopPropagation()}
          >
            <UIIcon name="more-horizontal" size="sm" />
          </button>
        </UITooltip>
      </UIDropdown>
    );
  };

  const renderLinks = (entries: NavigationItem[], depth = 0): React.ReactNode => entries.map(item => {
    if (item.type === 'divider') { return <div key={item.key} className={styles.panelDivider} />; }

    if (item.collapsible && item.children?.length) {
      const hasCurrentChild = Boolean(currentLeaf && containsItem(item, currentLeaf.key));
      const isExpanded = Boolean(normalizedFilter) || expandedSet.has(item.key) || hasCurrentChild;
      return (
        <div key={item.key}>
          <div className={styles.linkRow}>
            <UITooltip
              title={item.shortLabel && item.shortLabel !== item.label ? item.label : undefined}
              placement="right"
            >
              <button
                type="button"
                role="menuitem"
                aria-label={item.label}
                aria-expanded={isExpanded}
                className={styles.panelLink}
                onClick={() => toggleExpanded(item.key)}
              >
                <span className={styles.panelChevron} aria-hidden="true">
                  <UIIcon name={isExpanded ? 'chevron-down' : 'chevron-right'} size="xs" />
                </span>
                {item.icon && <span className={styles.panelLinkIcon}>{item.icon}</span>}
                <span className={styles.panelLinkLabel}>{item.shortLabel ?? item.label}</span>
              </button>
            </UITooltip>
            {renderActionsButton(item)}
          </div>
          {isExpanded && (
            <div className={styles.collapsibleChildren}>
              {renderLinks(item.children, depth + 1)}
            </div>
          )}
        </div>
      );
    }

    if (item.type === 'group' || item.children?.length) {
      const groupClass = isAppsPanel && item.type === 'group' && !item.path
        ? styles.sectionLabel
        : styles.groupLabel;
      return <div key={item.key} className={styles.linkGroup}>
        {item.path
          ? (
            <UITooltip
              title={item.shortLabel && item.shortLabel !== item.label ? item.label : undefined}
              placement="right"
            >
              <UIButton variant="text" htmlType="button" role="menuitem" aria-label={item.label}
                className={styles.panelLink}
                aria-current={currentLeaf?.key === item.key ? 'page' : undefined}
                onClick={() => { setSectionOverride(undefined); navigateWithOverlay(item.path!); }}>{item.shortLabel ?? item.label}</UIButton>
            </UITooltip>
          )
          : <div className={groupClass}>{item.shortLabel ?? item.label}</div>}
        <div className={depth > 0 ? styles.nestedLinks : undefined}>{renderLinks(item.children ?? [], depth + 1)}</div>
      </div>;
    }

    if (item.actions?.length) {
      return (
        <div key={item.key} className={styles.linkRow}>
          <UITooltip
            title={item.shortLabel && item.shortLabel !== item.label ? item.label : undefined}
            placement="right"
          >
            <UIButton variant="text" htmlType="button" role="menuitem" aria-label={item.label}
              className={styles.panelLink}
              aria-current={currentLeaf?.key === item.key ? 'page' : undefined}
              onClick={() => { setSectionOverride(undefined); if (item.path) { navigateWithOverlay(item.path); } }}>
              {item.icon && <span className={styles.panelLinkIcon}>{item.icon}</span>}
              <span className={styles.panelLinkLabel}>{item.shortLabel ?? item.label}</span>
            </UIButton>
          </UITooltip>
          {renderActionsButton(item)}
        </div>
      );
    }

    return (
      <UITooltip
        key={item.key}
        title={item.shortLabel && item.shortLabel !== item.label ? item.label : undefined}
        placement="right"
      >
        <UIButton variant="text" htmlType="button" role="menuitem" aria-label={item.label}
          className={styles.panelLink}
          aria-current={currentLeaf?.key === item.key ? 'page' : undefined}
          onClick={() => { setSectionOverride(undefined); if (item.path) { navigateWithOverlay(item.path); } }}>
          {item.icon && <span className={styles.panelLinkIcon}>{item.icon}</span>}
          <span className={styles.panelLinkLabel}>{item.shortLabel ?? item.label}</span>
        </UIButton>
      </UITooltip>
    );
  });

  const profileItems: UIMenuProps['items'] = profileMenuItems || [
    { key: 'settings', label: t('nav.settings', undefined, 'Settings'), onClick: () => onNavigate?.('/settings') },
    ...(onLogout ? [{ key: 'logout', label: t('shell.signOut', undefined, 'Logout'), danger: true, onClick: onLogout }] : []),
  ];
  const helpItems = [
    ...(onOpenShortcuts
      ? [{
          key: 'shortcuts',
          label: t('shell.keyboardShortcutsWithHint', undefined, 'Keyboard shortcuts (?)'),
          onClick: () => { setHelpOpen(false); onOpenShortcuts(); },
        }]
      : []),
    {
      key: 'docs',
      label: t('shell.documentation', undefined, 'Documentation'),
      onClick: () => {
        setHelpOpen(false);
        if (hostBridge.isNative) {
          void hostBridge.openExternal('https://github.com/kb-labs');
        } else {
          window.open('https://github.com/kb-labs', '_blank', 'noopener,noreferrer');
        }
      },
    },
  ];
  const renderPopoverMenu = (
    menuItems: UIMenuProps['items'],
    opts: { header?: string; ariaLabel: string; onClose: () => void },
  ) => (
    <div
      role="menu"
      aria-label={opts.ariaLabel}
      className={styles.popoverMenu}
      onClick={(e) => e.stopPropagation()}
    >
      {opts.header && (
        <UITooltip title={opts.header} placement="right">
          <div className={styles.popoverMenuHeader}>
            {opts.header}
          </div>
        </UITooltip>
      )}
      {(menuItems ?? []).map((entry, idx) => {
        if (!entry || typeof entry !== 'object') {
          return null;
        }
        if ('type' in entry && entry.type === 'divider') {
          return <div key={entry.key ?? `div-${idx}`} role="separator" className={styles.popoverMenuDivider} />;
        }
        const label = 'label' in entry ? entry.label : null;
        const danger = 'danger' in entry && Boolean(entry.danger);
        const disabled = 'disabled' in entry && Boolean(entry.disabled);
        const onClick = 'onClick' in entry ? entry.onClick : undefined;
        return (
          <button
            key={String(entry.key ?? idx)}
            type="button"
            role="menuitem"
            disabled={disabled}
            data-menu-key={String(entry.key ?? idx)}
            className={`${styles.popoverMenuItem} ${danger ? styles.popoverMenuItemDanger : ''}`}
            onClick={(event) => {
              opts.onClose();
              onClick?.({
                key: String(entry.key ?? idx),
                keyPath: [String(entry.key ?? idx)],
                domEvent: event,
                item: null as never,
              });
            }}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
  const hasNotifications = onMarkNotificationAsRead && onMarkAllNotificationsAsRead &&
    onClearAllNotifications && onClearNotification;

  const panelElement = !collapsed && (
    <section
      className={overlayPanel ? `${styles.panel} ${styles.overlayPanel}` : styles.panel}
      aria-label={panelTitle}
      style={overlayPanel ? { left: collapsedWidth, width: Math.max(width - collapsedWidth, 240) } : undefined}
      data-testid={overlayPanel ? 'studio-tablet-overlay-panel' : undefined}
    >
      <div className={styles.panelHeader}>
        <span className={styles.panelHeaderTitle}>{panelTitle}</span>
        {!externalPanelToggle && (
          <UITooltip title={t('shell.collapsePanel', undefined, 'Collapse sidebar')}>
            <UIButton variant="text" htmlType="button" className={styles.panelToggle} aria-label={t('shell.collapsePanel', undefined, 'Collapse sidebar')}
              onClick={() => setCollapsed(true)}>
              <UIIcon name="panel-left-close" size="base" />
            </UIButton>
          </UITooltip>
        )}
      </div>
      {showFilter && (
        <div className={styles.panelFilter}>
          <UIInput
            aria-label={t('shell.filterApps', undefined, 'Filter apps')}
            placeholder={t('shell.filterApps', undefined, 'Filter apps')}
            size="small"
            allowClear
            prefix={<UIIcon name="search" size="xs" />}
            value={filterQuery}
            onChange={(value) => setFilterQuery(value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && filterQuery) {
                event.stopPropagation();
                setFilterQuery('');
              }
            }}
          />
        </div>
      )}
      <div className={styles.panelScroll} key={activeRailKey}>
        {(activeRailKey === contextKey ? resolvedContextPanel : undefined) ?? (
          <div role="menu" aria-label={panelTitle}>
            {normalizedFilter && panelEntries.length === 0
              ? <div className={styles.emptyFilter}>{t('shell.noMatchingApps', undefined, 'No matching apps')}</div>
              : renderLinks(panelEntries)}
          </div>
        )}
      </div>
      {isAppsPanel && panelFooter && <div className={styles.panelFooter}>{panelFooter}</div>}
    </section>
  );

  return (
    <>
      {overlayPanel && !collapsed && (
        <div
          className={styles.overlayBackdrop}
          aria-hidden="true"
          onClick={() => setCollapsed(true)}
        />
      )}
      <aside
        data-collapsed={(overlayPanel ? true : collapsed) ? 'true' : undefined}
        className={styles.sider}
        style={{ width: overlayPanel || collapsed ? collapsedWidth : width }}
      >
        <div className={styles.sidebarBody}>
          <div className={styles.rail}>
            <div className={styles.projectHeader}>
              {projectSelector ? projectSelector(true) : (
                <UITooltip title="KB Labs Studio" placement="right" trigger={['hover', 'focus']}>
                  <button
                    type="button"
                    className={styles.brandButton}
                    aria-label="KB Labs Studio"
                    onClick={() => {
                      setSectionOverride(undefined);
                      if (selectedUrl !== '/') {
                        onNavigate?.('/');
                      }
                    }}
                  >
                    <span className={styles.projectMark} aria-hidden="true">
                      <UIIcon name="flask" size="sm" />
                    </span>
                  </button>
                </UITooltip>
              )}
            </div>
            {!externalPanelToggle && collapsed && <UITooltip title={t('shell.expandPanel', undefined, 'Expand sidebar')} placement="right" trigger={['hover', 'focus']}>
              <UIButton variant="text" htmlType="button" className={styles.railButton} aria-label={t('shell.expandPanel', undefined, 'Expand sidebar')} onClick={() => setCollapsed(false)}>
                <UIIcon name="panel-left-open" size="base" />
              </UIButton>
            </UITooltip>}
            <div className={styles.railDivider} />
            <nav className={styles.railScroll} aria-label={t('shell.workspaceNavigation', undefined, 'Workspace navigation')}>
              <div role="menu" aria-label={t('nav.workspace', undefined, 'Workspace')}>
                <div className={styles.railGroup}>{coreRailItems.map(railButton)}</div>
                {coreRailItems.length > 0 && appRailItems.length > 0 && (
                  <div className={styles.railGroupDivider} aria-hidden="true" />
                )}
                {appRailItems.length > 0 && (
                  <div className={styles.railGroup}>{appRailItems.map(railButton)}</div>
                )}
              </div>
            </nav>
            <div className={styles.railFooter}>
              {hasNotifications && <div className={styles.bellWrap}>
                <KBNotificationBell pendingRequests={pendingRequests} notifications={notifications} unreadCount={unreadNotificationsCount}
                  onMarkAsRead={onMarkNotificationAsRead!} onMarkAllAsRead={onMarkAllNotificationsAsRead!}
                  onClearAll={onClearAllNotifications!} onClearNotification={onClearNotification!}
                  onNotificationClick={onNotificationClick} />
              </div>}
              <div role="menu" aria-label={t('shell.adminAndSettings', undefined, 'Administration and settings')}>{settingsItems.map(railButton)}</div>
              <UIDropdown
                trigger={['click']}
                placement="rightBottom"
                open={helpOpen}
                onOpenChange={setHelpOpen}
                overlayStyle={{ zIndex: 1300 }}
                popupRender={() =>
                  renderPopoverMenu(helpItems, {
                    ariaLabel: t('shell.help', undefined, 'Help'),
                    onClose: () => setHelpOpen(false),
                  })
                }
              >
                <UITooltip title={t('shell.help', undefined, 'Help')} placement="right" trigger={['hover', 'focus']} open={helpOpen ? false : undefined}>
                  <UIButton
                    variant="text"
                    htmlType="button"
                    className={styles.railButton}
                    aria-label={t('shell.help', undefined, 'Help')}
                    aria-expanded={helpOpen}
                  >
                    <UIIcon name="help-circle" size="base" />
                  </UIButton>
                </UITooltip>
              </UIDropdown>
              <UIDropdown
                placement="topLeft"
                trigger={['click']}
                open={profileOpen}
                onOpenChange={setProfileOpen}
                overlayStyle={{ zIndex: 1300 }}
                popupRender={() =>
                  renderPopoverMenu(profileItems, {
                    header: userName || undefined,
                    ariaLabel: t('shell.profileMenu', { userName }, 'Profile menu: {userName}'),
                    onClose: () => setProfileOpen(false),
                  })
                }
              >
                <UITooltip title={userName} placement="right" trigger={['hover']} open={profileOpen ? false : undefined}>
                  <button
                    type="button"
                    className={styles.avatarButton}
                    aria-expanded={profileOpen}
                    aria-label={t('shell.profileMenu', { userName }, 'Profile menu: {userName}')}
                  >
                    {userAvatar ? <img src={userAvatar} alt="" /> : <span>{userName.charAt(0).toUpperCase()}</span>}
                  </button>
                </UITooltip>
              </UIDropdown>
            </div>
          </div>
          {!overlayPanel && panelElement}
        </div>
      </aside>
      {overlayPanel && panelElement}
    </>
  );
}
