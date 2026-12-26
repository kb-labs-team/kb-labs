import * as React from 'react';
import { Link } from 'react-router-dom';
import type { MenuProps } from 'antd';
import { useActiveShellBack, useHostBridge, useLocale } from '@kb-labs/studio-hooks';
import { UIDrawer, UIInput, UISegmented, UITooltip } from '@kb-labs/studio-ui-kit';
import {
  Activity,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Blocks,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  GripVertical,
  LogOut,
  Menu,
  MoreHorizontal,
  PanelLeft,
  PanelsTopLeft,
  Search,
  Settings2,
  User,
} from 'lucide-react';
import { KBNotificationBell } from './kb-notification-bell';
import { isGlobalScopePath } from './utils';
import {
  containsItem,
  filterApps,
  findCurrent,
  findItem,
  firstPath,
  RailIcon,
  type KBSidebarProps,
  type NavigationItem,
} from './kb-sidebar';
import { resolveShellBack } from './resolve-shell-back';
import { isGlobalScopePath } from './scope-path';
import styles from './kb-mobile-shell.module.css';

interface BottomTabSpec {
  key: string;
  label: string;
  icon: React.ReactNode;
  active: boolean;
  attention?: string;
  onPress: () => void;
}

type AntMenuItem = NonNullable<MenuProps['items']>[number];

interface ActionMenuEntryObject {
  key?: React.Key;
  type?: 'divider' | 'group' | 'submenu';
  label?: React.ReactNode;
  danger?: boolean;
  disabled?: boolean;
  children?: AntMenuItem[];
  onClick?: (info: {
    key: string;
    keyPath: string[];
    domEvent: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>;
    item: React.ReactInstance;
  }) => void;
}

function isActionMenuObject(entry: AntMenuItem): entry is NonNullable<AntMenuItem> & ActionMenuEntryObject {
  return Boolean(entry && typeof entry === 'object');
}

function reorderKeys(
  visibleKeys: string[],
  fromIndex: number,
  toIndex: number,
): string[] {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= visibleKeys.length || toIndex >= visibleKeys.length) {
    return visibleKeys;
  }
  const next = [...visibleKeys];
  const [moved] = next.splice(fromIndex, 1);
  if (moved !== undefined) {
    next.splice(toIndex, 0, moved);
  }
  return next;
}

function findMatchingItem(
  items: NavigationItem[],
  predicate: (item: NavigationItem) => boolean,
): NavigationItem | undefined {
  for (const item of items) {
    if (predicate(item)) {
      return item;
    }
    const child = findMatchingItem(item.children ?? [], predicate);
    if (child) {
      return child;
    }
  }
}

function isFederatedPluginItem(item: NavigationItem): boolean {
  return item.key.startsWith('plugin-') && Boolean(firstPath(item));
}

export interface KBMobileChromeProps {
  sidebarProps: Omit<KBSidebarProps, 'collapsed' | 'onCollapse'>;
}

export interface KBMobileShellProps {
  sidebarProps: Omit<KBSidebarProps, 'collapsed' | 'onCollapse'>;
  children?: React.ReactNode;
}

export function KBMobileChrome({ sidebarProps }: KBMobileChromeProps) {
  const { t } = useLocale();
  const {
    items,
    currentPath,
    onNavigate,
    onLogout,
    profileMenuItems,
    userName: userNameProp,
    onOpenSearch,
    mobileProjectSelector,
    projectSelector,
    contextPanel,
    renderContextPanel,
    contextKey,
    expandedKeys = [],
    onExpandedChange,
    onReorderPinned,
    panelFooter,
    notifications = [],
    pendingRequests,
    unreadNotificationsCount = 0,
    onMarkNotificationAsRead,
    onMarkAllNotificationsAsRead,
    onClearAllNotifications,
    onClearNotification,
    onNotificationClick,
  } = sidebarProps;

  const userName = userNameProp ?? t('shell.user', undefined, 'User');
  const [contextOpen, setContextOpen] = React.useState(false);
  const [appsOpen, setAppsOpen] = React.useState(false);
  const [hubTab, setHubTab] = React.useState<'apps' | 'workspace'>('apps');
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [filterQuery, setFilterQuery] = React.useState('');
  const [actionTarget, setActionTarget] = React.useState<NavigationItem | null>(null);
  const [expandedActionGroups, setExpandedActionGroups] = React.useState<Record<string, boolean>>({});

  // Pointer-based DnD state for Pinned tiles
  const pinnedGridRef = React.useRef<HTMLDivElement | null>(null);
  const [dragState, setDragState] = React.useState<{
    key: string;
    fromIndex: number;
    overIndex: number;
    dx: number;
    dy: number;
  } | null>(null);
  const suppressTileClickRef = React.useRef(false);

  const edgeSwipeStart = React.useRef<{ x: number; y: number } | null>(null);
  const hostBridge = useHostBridge();

  const current = React.useMemo(() => findCurrent(items, currentPath), [items, currentPath]);
  const currentLeaf = current[current.length - 1];
  const section = findItem(items, contextKey) ?? current[0] ?? items[0];
  const activeRailKey = section?.key;
  const panelTitle = section?.label ?? t('shell.studio', undefined, 'Studio');
  const topbarTitle = currentLeaf?.label ?? panelTitle;
  const activeBack = useActiveShellBack();
  const shellBack = React.useMemo(
    () =>
      resolveShellBack(activeBack, currentPath ?? '', currentLeaf, {
        back: t('common.back', undefined, 'Back'),
        backTo: (label) => t('shell.backTo', { label }, 'Back to {label}'),
      }),
    [activeBack, currentPath, currentLeaf, t],
  );

  const closeContext = React.useCallback(() => setContextOpen(false), []);
  const closeAllDrawers = React.useCallback(() => {
    setContextOpen(false);
    setAppsOpen(false);
    setMenuOpen(false);
    setActionTarget(null);
  }, []);

  const navigateAndClose = React.useCallback(
    (path: string) => {
      onNavigate?.(path);
      closeAllDrawers();
    },
    [onNavigate, closeAllDrawers],
  );

  // Close open drawers automatically when route changes.
  React.useEffect(() => {
    setContextOpen(false);
    setAppsOpen(false);
    setMenuOpen(false);
    setActionTarget(null);
  }, [currentPath]);

  // Reset expanded action submenu groups when target changes.
  React.useEffect(() => {
    setExpandedActionGroups({});
  }, [actionTarget?.key]);

  const resolvedContextPanel = renderContextPanel
    ? renderContextPanel(closeContext)
    : contextPanel;

  const sectionEntries = React.useMemo(
    () => section?.children ?? (section?.path ? [section] : []),
    [section],
  );
  const hasContextDrawer = Boolean(
    resolvedContextPanel || (section?.children && section.children.length > 1),
  );

  const expandedSet = React.useMemo(() => new Set(expandedKeys), [expandedKeys]);
  const toggleExpanded = (key: string) => {
    const next = expandedSet.has(key)
      ? expandedKeys.filter((existing) => existing !== key)
      : [...expandedKeys, key];
    onExpandedChange?.(next);
  };

  // Sync actionTarget if the underlying item updates (e.g. after pinning/unpinning).
  const pinnedItems = React.useMemo(() => items.filter((item) => item.pinned), [items]);
  const allAppsKeys = React.useMemo(() => pinnedItems.map((item) => item.key), [pinnedItems]);

  const commitReorder = React.useCallback(
    (nextVisibleOrder: string[]) => {
      if (!onReorderPinned) {
        return;
      }
      onReorderPinned(nextVisibleOrder);
    },
    [onReorderPinned],
  );

  const movePinnedByDelta = (itemKey: string, delta: -1 | 1) => {
    const index = allAppsKeys.indexOf(itemKey);
    const nextIndex = index + delta;
    if (index === -1 || nextIndex < 0 || nextIndex >= allAppsKeys.length) {
      return;
    }
    commitReorder(reorderKeys(allAppsKeys, index, nextIndex));
  };

  const handlePinDragStart = (
    event: React.PointerEvent<HTMLButtonElement>,
    itemKey: string,
    fromIndex: number,
  ) => {
    if (event.button !== 0 && event.pointerType === 'mouse') {
      return;
    }
    event.stopPropagation();
    event.preventDefault();

    const startX = event.clientX;
    const startY = event.clientY;
    const gridEl = pinnedGridRef.current;
    const pointerId = event.pointerId;
    let latestOverIndex = fromIndex;
    suppressTileClickRef.current = true;

    // Snapshot static tile rects before any transform moves the dragged tile.
    const tileSnapshots = gridEl
      ? Array.from(gridEl.querySelectorAll<HTMLElement>('[data-pin-key]')).map((el, idx) => ({
          idx,
          key: el.getAttribute('data-pin-key'),
          rect: el.getBoundingClientRect(),
        }))
      : [];

    setDragState({ key: itemKey, fromIndex, overIndex: fromIndex, dx: 0, dy: 0 });

    const computeOverIndex = (clientX: number, clientY: number): number => {
      if (tileSnapshots.length === 0) {
        return fromIndex;
      }
      let bestIndex = fromIndex;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const { idx, rect } of tileSnapshots) {
        if (
          clientX >= rect.left &&
          clientX <= rect.right &&
          clientY >= rect.top &&
          clientY <= rect.bottom
        ) {
          return idx;
        }
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const dist = Math.hypot(clientX - cx, clientY - cy);
        if (dist < bestDist) {
          bestDist = dist;
          bestIndex = idx;
        }
      }
      return bestIndex;
    };

    const handleMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) {
        return;
      }
      if (moveEvent.cancelable) {
        moveEvent.preventDefault();
      }
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      const overIndex = computeOverIndex(moveEvent.clientX, moveEvent.clientY);
      latestOverIndex = overIndex;
      setDragState({ key: itemKey, fromIndex, overIndex, dx, dy });
    };

    const handleEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) {
        return;
      }
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleEnd);
      window.removeEventListener('pointercancel', handleEnd);

      const finalOver = computeOverIndex(endEvent.clientX, endEvent.clientY);
      const targetIndex = finalOver !== fromIndex ? finalOver : latestOverIndex;
      setDragState(null);
      if (targetIndex !== fromIndex) {
        commitReorder(reorderKeys(allAppsKeys, fromIndex, targetIndex));
      }
      window.setTimeout(() => {
        suppressTileClickRef.current = false;
      }, 60);
    };

    window.addEventListener('pointermove', handleMove, { passive: false });
    window.addEventListener('pointerup', handleEnd);
    window.addEventListener('pointercancel', handleEnd);
  };

  const renderActionsButton = (item: NavigationItem) => {
    if (!item.actions?.length) {
      return null;
    }
    return (
      <UITooltip title={t('shell.moreActionsFor', { label: item.label }, 'More actions for {label}')}>
        <button
          type="button"
          className={styles.rowActionsBtn}
          aria-label={t('shell.moreActionsFor', { label: item.label }, 'More actions for {label}')}
          onClick={(event) => {
            event.stopPropagation();
            setActionTarget(item);
          }}
        >
          <MoreHorizontal size={16} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </UITooltip>
    );
  };

  const renderEntries = (
    entries: NavigationItem[],
    activeQuery = '',
    depth = 0,
  ): React.ReactNode => {
    const rendered: React.ReactNode[] = [];
    let rowBucket: NavigationItem[] = [];
    const isSubNested = depth >= 2;
    const isGroupChild = depth === 1;

    const flushRows = (bucketKey: string) => {
      if (rowBucket.length === 0) {
        return;
      }
      const rows = rowBucket;
      rowBucket = [];
      const content = rows.map((item) => {
        if (item.collapsible && item.children?.length) {
          const hasCurrentChild = Boolean(currentLeaf && containsItem(item, currentLeaf.key));
          const isExpanded = Boolean(activeQuery) || expandedSet.has(item.key) || hasCurrentChild;
          return (
            <div key={item.key} className={isSubNested ? styles.nestedItem : styles.groupedItem}>
              <div className={styles.linkRow}>
                <button
                  type="button"
                  role="menuitem"
                  aria-label={item.label}
                  aria-expanded={isExpanded}
                  className={item.actions?.length ? styles.linkButton : `${styles.linkButton} ${styles.linkButtonNoActions}`}
                  onClick={() => toggleExpanded(item.key)}
                >
                  {item.icon && <span className={isSubNested ? styles.linkIcon : styles.linkIconWell}>{item.icon}</span>}
                  <span className={styles.linkLabel}>{item.label}</span>
                  <span className={styles.chevron} aria-hidden="true">
                    {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                  </span>
                </button>
                {renderActionsButton(item)}
              </div>
              {isExpanded && (
                <div className={styles.nestedChildren}>
                  {renderEntries(item.children, activeQuery, depth + 1)}
                </div>
              )}
            </div>
          );
        }

        return (
          <div key={item.key} className={isSubNested ? styles.nestedItem : styles.groupedItem}>
            <div className={styles.linkRow}>
              <button
                type="button"
                role="menuitem"
                aria-label={item.label}
                className={item.actions?.length ? styles.linkButton : `${styles.linkButton} ${styles.linkButtonNoActions}`}
                aria-current={currentLeaf?.key === item.key ? 'page' : undefined}
                onClick={() => {
                  if (item.path) {
                    navigateAndClose(item.path);
                  }
                }}
              >
                {item.icon && <span className={isSubNested ? styles.linkIcon : styles.linkIconWell}>{item.icon}</span>}
                <span className={styles.linkLabel}>{item.label}</span>
              </button>
              {renderActionsButton(item)}
            </div>
          </div>
        );
      });

      if (isSubNested || isGroupChild) {
        rendered.push(<React.Fragment key={bucketKey}>{content}</React.Fragment>);
      } else {
        rendered.push(
          <div key={bucketKey} className={styles.groupedList}>
            {content}
          </div>,
        );
      }
    };

    entries.forEach((item, index) => {
      if (item.type === 'divider') {
        flushRows(`rows-before-${item.key}-${index}`);
        return;
      }

      if (!item.collapsible && (item.type === 'group' || item.children?.length)) {
        flushRows(`rows-before-${item.key}-${index}`);
        rendered.push(
          <div key={item.key} className={styles.sheetSection}>
            {item.path ? (
              <div className={styles.groupedList}>
                <button
                  type="button"
                  role="menuitem"
                  aria-label={item.label}
                  className={`${styles.linkButton} ${styles.linkButtonNoActions}`}
                  aria-current={currentLeaf?.key === item.key ? 'page' : undefined}
                  onClick={() => navigateAndClose(item.path!)}
                >
                  {item.icon && <span className={styles.linkIconWell}>{item.icon}</span>}
                  <span className={styles.linkLabel}>{item.label}</span>
                </button>
                <div className={styles.nestedChildren}>
                  {renderEntries(item.children ?? [], activeQuery, 2)}
                </div>
              </div>
            ) : (
              <>
                <div className={styles.sheetSectionLabel}>{item.label}</div>
                <div className={styles.groupedList}>
                  {renderEntries(item.children ?? [], activeQuery, 1)}
                </div>
              </>
            )}
          </div>,
        );
        return;
      }

      rowBucket.push(item);
    });

    flushRows('rows-tail');
    return rendered;
  };

  // ── Pinned-first Bottom Tab Bar (5 slots) ───────────────────────────
  const homeItem = findItem(items, 'home');
  const activityItem = findItem(items, 'activity');
  const primaryPluginItem = findMatchingItem(items, isFederatedPluginItem);
  const observabilityItem = findItem(items, 'observability');
  const appsItem = findItem(items, 'apps');

  const isHomeActive = activeRailKey === 'home' && currentLeaf?.key !== 'activity';
  const tabs: BottomTabSpec[] = [
    {
      key: 'home',
      label: t('nav.short.home', undefined, 'Home'),
      icon: <PanelsTopLeft size={19} strokeWidth={1.7} aria-hidden="true" />,
      active: isHomeActive && !appsOpen && !menuOpen,
      onPress: () => {
        if (isHomeActive && hasContextDrawer) {
          setContextOpen(true);
        } else {
          navigateAndClose(firstPath(homeItem ?? { key: 'home', label: t('nav.home', undefined, 'Home'), path: '/' }) ?? '/');
        }
      },
    },
  ];

  // Slots 2 & 3: pinned apps take priority over defaults.
  for (const pinned of pinnedItems.slice(0, 2)) {
    const isActive = containsItem(pinned, activeRailKey) && !appsOpen && !menuOpen;
    tabs.push({
      key: pinned.key,
      label: pinned.label,
      icon: <RailIcon item={pinned} />,
      active: isActive,
      attention: pinned.attentionLabel,
      onPress: () => {
        if (isActive && hasContextDrawer) {
          setContextOpen(true);
        } else {
          const dest = firstPath(pinned);
          if (dest) {
            navigateAndClose(dest);
          }
        }
      },
    });
  }

  if (tabs.length < 3 && activityItem) {
    const activityPath = activityItem.path ?? '/p/activity';
    const isActive = currentPath === activityPath && !appsOpen && !menuOpen;
    tabs.push({
      key: 'activity',
      label: t('nav.short.activity', undefined, 'Activity'),
      icon: <Activity size={19} strokeWidth={1.7} aria-hidden="true" />,
      active: isActive,
      onPress: () => navigateAndClose(activityPath),
    });
  }

  if (tabs.length < 3) {
    const fallback = primaryPluginItem ?? observabilityItem;
    if (fallback) {
      const isActive = containsItem(fallback, activeRailKey) && !appsOpen && !menuOpen;
      tabs.push({
        key: fallback.key,
        label: t(`nav.short.${fallback.key}`, undefined, fallback.label),
        icon: <RailIcon item={fallback} />,
        active: isActive,
        attention: fallback.attentionLabel,
        onPress: () => {
          if (isActive && hasContextDrawer) {
            setContextOpen(true);
          } else {
            const dest = firstPath(fallback);
            if (dest) {
              navigateAndClose(dest);
            }
          }
        },
      });
    }
  }

  // Slot 4: Unified Navigation Hub (Apps | Workspace) — also highlighted when inside an unpinned app.
  const anyPrimaryTabActive = tabs.some((tab) => tab.active);
  const isUnpinnedAppRoute =
    !anyPrimaryTabActive &&
    Boolean(appsItem && currentLeaf && containsItem(appsItem, currentLeaf.key));
  tabs.push({
    key: 'apps',
    label: t('nav.short.apps', undefined, 'Apps'),
    icon: <Blocks size={19} strokeWidth={1.7} aria-hidden="true" />,
    active: appsOpen || (!menuOpen && isUnpinnedAppRoute),
    attention: appsItem?.attentionLabel,
    onPress: () => {
      if (appsOpen) {
        setAppsOpen(false);
        return;
      }
      setContextOpen(false);
      setMenuOpen(false);
      setActionTarget(null);
      setHubTab('apps');
      setAppsOpen(true);
    },
  });

  // Slot 5: Focused Account & System sheet (no duplicated app/workspace trees).
  const isMenuRouteActive = React.useMemo(() => {
    if (!currentPath) { return false; }
    return ['/marketplace', '/admin', '/observability', '/settings', '/account'].some(
      (prefix) => currentPath === prefix || currentPath.startsWith(`${prefix}/`),
    );
  }, [currentPath]);

  tabs.push({
    key: 'menu',
    label: t('nav.short.menu', undefined, 'Menu'),
    icon: <Menu size={19} strokeWidth={1.7} aria-hidden="true" />,
    active: menuOpen || (!appsOpen && !contextOpen && isMenuRouteActive),
    onPress: () => {
      if (menuOpen) {
        setMenuOpen(false);
        return;
      }
      setContextOpen(false);
      setAppsOpen(false);
      setActionTarget(null);
      setMenuOpen(true);
    },
  });

  const normalizedFilter = filterQuery.trim();
  const appChildren = React.useMemo(() => appsItem?.children ?? [], [appsItem]);
  const filteredApps = React.useMemo(
    () => (normalizedFilter ? filterApps(appChildren, normalizedFilter) : appChildren),
    [appChildren, normalizedFilter],
  );
  const filteredPinned = React.useMemo(() => {
    if (!normalizedFilter) {
      return pinnedItems;
    }
    const q = normalizedFilter.toLowerCase();
    return pinnedItems.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.children?.some((child) => child.label.toLowerCase().includes(q)),
    );
  }, [pinnedItems, normalizedFilter]);

  // Core workspace sections for the Workspace tab of the unified hub (flat, single-level).
  const workspaceSections = React.useMemo(() => {
    const core = items.filter((item) => item.key !== 'apps' && !item.pinned);
    const list: NavigationItem[] = [];
    core.forEach((item) => {
      if (item.key === 'home' && item.children?.length) {
        item.children.forEach((child) => {
          if (child.type !== 'divider') {
            list.push(child);
          }
        });
      } else if (item.type !== 'divider') {
        list.push(item);
      }
    });
    return list;
  }, [items]);

  const menuTopLevelLinks = React.useMemo(
    () => ['observability', 'plugins', 'admin']
      .map((key) => findItem(items, key))
      .filter((item): item is NavigationItem => Boolean(item)),
    [items],
  );

  const profileItems: MenuProps['items'] = profileMenuItems || [
    { key: 'settings', label: t('nav.settings', undefined, 'Settings'), onClick: () => navigateAndClose('/settings') },
    ...(onLogout ? [{ key: 'logout', label: t('shell.signOut', undefined, 'Logout'), danger: true, onClick: onLogout }] : []),
  ];

  const hasNotifications =
    onMarkNotificationAsRead &&
    onMarkAllNotificationsAsRead &&
    onClearAllNotifications &&
    onClearNotification;

  // Left-edge swipe-to-open for the contextual drawer.
  React.useEffect(() => {
    const onTouchStart = (event: TouchEvent) => {
      if (!hasContextDrawer || contextOpen || appsOpen || menuOpen || actionTarget) {
        edgeSwipeStart.current = null;
        return;
      }
      const touch = event.touches[0];
      if (touch && touch.clientX <= 24) {
        edgeSwipeStart.current = { x: touch.clientX, y: touch.clientY };
      } else {
        edgeSwipeStart.current = null;
      }
    };

    const onTouchEnd = (event: TouchEvent) => {
      const start = edgeSwipeStart.current;
      edgeSwipeStart.current = null;
      const touch = event.changedTouches[0];
      if (!start || !touch) {
        return;
      }
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (dx > 56 && dx > Math.abs(dy) * 1.4) {
        setContextOpen(true);
      }
    };

    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchend', onTouchEnd, { passive: true });
    return () => {
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchend', onTouchEnd);
    };
  }, [hasContextDrawer, contextOpen, appsOpen, menuOpen, actionTarget]);

  const renderActionItems = (menuItems: AntMenuItem[], prefix = 'act'): React.ReactNode => {
    const nodes: React.ReactNode[] = [];
    let bucket: ActionMenuEntryObject[] = [];

    const flush = (key: string) => {
      if (bucket.length === 0) {
        return;
      }
      const rows = bucket;
      bucket = [];
      nodes.push(
        <div key={key} className={styles.groupedList}>
          {rows.map((entry, idx) => {
            const entryKey = String(entry.key ?? `${prefix}-${idx}`);
            const hasChildren = Boolean(entry.children?.length);
            const isExpanded = Boolean(expandedActionGroups[entryKey]);

            if (hasChildren) {
              return (
                <div key={entryKey} className={styles.groupedItem}>
                  <button
                    type="button"
                    role="menuitem"
                    aria-expanded={isExpanded}
                    disabled={entry.disabled}
                    className={`${styles.linkButton} ${styles.linkButtonNoActions} ${styles.actionSheetBtn}`}
                    onClick={() =>
                      setExpandedActionGroups((prev) => ({
                        ...prev,
                        [entryKey]: !prev[entryKey],
                      }))
                    }
                  >
                    <span className={styles.linkLabel}>{entry.label}</span>
                    <span className={styles.chevron} aria-hidden="true">
                      {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    </span>
                  </button>
                  {isExpanded && (
                    <div className={styles.actionSheetSubList}>
                      {entry.children!.map((child, childIdx) => {
                        if (!isActionMenuObject(child) || child.type === 'divider' || !child.label) {
                          return null;
                        }
                        const childKey = String(child.key ?? `${entryKey}-${childIdx}`);
                        return (
                          <div key={childKey} className={styles.nestedItem}>
                            <button
                              type="button"
                              role="menuitem"
                              disabled={child.disabled}
                              className={[
                                styles.linkButton,
                                styles.linkButtonNoActions,
                                styles.actionSheetBtn,
                                child.danger && styles.dangerLink,
                              ]
                                .filter(Boolean)
                                .join(' ')}
                              onClick={() => {
                                child.onClick?.({
                                  key: childKey,
                                  keyPath: [childKey, entryKey],
                                  domEvent: undefined as never,
                                  item: undefined as never,
                                });
                                setActionTarget(null);
                              }}
                            >
                              <span className={styles.linkLabel}>{child.label}</span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            }

            return (
              <div key={entryKey} className={styles.groupedItem}>
                <button
                  type="button"
                  role="menuitem"
                  disabled={entry.disabled}
                  className={[
                    styles.linkButton,
                    styles.linkButtonNoActions,
                    styles.actionSheetBtn,
                    entry.danger && styles.dangerLink,
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => {
                    entry.onClick?.({
                      key: entryKey,
                      keyPath: [entryKey],
                      domEvent: undefined as never,
                      item: undefined as never,
                    });
                    setActionTarget(null);
                  }}
                >
                  <span className={styles.linkLabel}>{entry.label}</span>
                </button>
              </div>
            );
          })}
        </div>,
      );
    };

    menuItems.forEach((raw, idx) => {
      if (!isActionMenuObject(raw)) {
        return;
      }
      if (raw.type === 'divider') {
        flush(`${prefix}-before-${idx}`);
        return;
      }
      if (raw.label) {
        bucket.push(raw);
      }
    });
    flush(`${prefix}-tail`);
    return nodes;
  };

  const userInitial = userName.trim().charAt(0).toUpperCase() || 'U';
  const canReorderPinned = Boolean(onReorderPinned) && pinnedItems.length >= 2 && !normalizedFilter;
  const actionPinnedIndex = actionTarget ? allAppsKeys.indexOf(actionTarget.key) : -1;

  return (
    <>
      <header className={styles.topbar} data-testid="studio-mobile-topbar">
        <div className={styles.topbarLeft}>
          {shellBack ? (
            shellBack.onBack ? (
              <UITooltip title={shellBack.label}>
                <button
                  type="button"
                  className={styles.topbarBackButton}
                  aria-label={shellBack.label}
                  data-testid="studio-shell-back"
                  onClick={shellBack.onBack}
                >
                  <ArrowLeft size={17} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </UITooltip>
            ) : shellBack.to ? (
              <UITooltip title={shellBack.label}>
                <Link
                  to={shellBack.to}
                  className={styles.topbarBackButton}
                  aria-label={shellBack.label}
                  data-testid="studio-shell-back"
                >
                  <ArrowLeft size={17} strokeWidth={1.8} aria-hidden="true" />
                </Link>
              </UITooltip>
            ) : null
          ) : null}
          {hasContextDrawer ? (
            <button
              type="button"
              className={styles.contextTrigger}
              aria-label={t('shell.openSectionNav', { label: panelTitle }, 'Open {label} navigation')}
              onClick={() => setContextOpen(true)}
              data-testid="studio-context-trigger"
            >
              <PanelLeft size={16} strokeWidth={1.75} className={styles.contextTriggerIcon} aria-hidden="true" />
              <span className={styles.contextTriggerLabel}>{topbarTitle}</span>
              {section?.attentionLabel && <span className={styles.attentionDot} aria-hidden="true" />}
            </button>
          ) : (
            <span className={styles.topbarStaticTitle}>{topbarTitle}</span>
          )}
          {!isGlobalScopePath(currentPath) && (mobileProjectSelector || projectSelector) && (
            <>
              <span className={styles.topbarSlash} aria-hidden="true">/</span>
              {mobileProjectSelector ? mobileProjectSelector() : projectSelector?.(false)}
            </>
          )}
        </div>
        <div className={styles.topbarRight}>
          {onOpenSearch && (
            <button
              type="button"
              className={styles.iconButton}
              aria-label={t('common.search', undefined, 'Search')}
              onClick={onOpenSearch}
            >
              <Search size={17} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
          {hasNotifications && (
            <KBNotificationBell
              pendingRequests={pendingRequests}
              notifications={notifications}
              unreadCount={unreadNotificationsCount}
              onMarkAsRead={onMarkNotificationAsRead!}
              onMarkAllAsRead={onMarkAllNotificationsAsRead!}
              onClearAll={onClearAllNotifications!}
              onClearNotification={onClearNotification!}
              onNotificationClick={onNotificationClick}
            />
          )}
        </div>
      </header>

      <nav
        className={styles.bottomBar}
        aria-label={t('shell.mobileNavigation', undefined, 'Mobile navigation')}
        data-testid="studio-mobile-bottom-bar"
      >
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            className={[styles.tabButton, tab.active && styles.tabButtonActive].filter(Boolean).join(' ')}
            aria-current={tab.active ? 'page' : undefined}
            aria-label={tab.label}
            aria-description={tab.attention}
            onClick={tab.onPress}
          >
            <span className={styles.tabIconPill}>
              {tab.icon}
              {tab.attention && <span className={styles.attentionDot} aria-hidden="true" />}
            </span>
            <span className={styles.tabLabel}>{tab.label}</span>
          </button>
        ))}
      </nav>

      {/* Contextual Slide-Over Drawer (page context only: Agent chats, Marketplace, Workflows sub-nav) */}
      <UIDrawer
        title={panelTitle}
        placement="left"
        width="min(86vw, 340px)"
        open={contextOpen}
        onClose={closeContext}
      >
        <div className={styles.drawerBody} data-testid="studio-context-drawer-body">
          {resolvedContextPanel ?? (
            <div role="menu" aria-label={panelTitle}>
              {renderEntries(sectionEntries)}
            </div>
          )}
        </div>
      </UIDrawer>

      {/* Unified Navigation Hub Sheet (Apps | Workspace) with half/full detents + Pinned DnD */}
      <UIDrawer
        title={hubTab === 'apps' ? t('nav.apps', undefined, 'Apps') : t('nav.workspace', undefined, 'Workspace')}
        placement="bottom"
        snapPoints={[0.62, 0.92]}
        defaultSnap="half"
        open={appsOpen}
        onClose={() => setAppsOpen(false)}
        mobileBottomSheet
      >
        <div data-testid="studio-apps-sheet" className={styles.sheetStack}>
          <div className={styles.hubSegmentWrap}>
            <UISegmented
              block
              value={hubTab}
              onChange={(value) => setHubTab(value === 'workspace' ? 'workspace' : 'apps')}
              options={[
                { value: 'apps', label: t('nav.apps', undefined, 'Apps') },
                { value: 'workspace', label: t('nav.workspace', undefined, 'Workspace') },
              ]}
            />
          </div>

          {hubTab === 'apps' ? (
            <>
              {(pinnedItems.length > 0 || appChildren.length > 0) && (
                <div className={styles.filterWrap}>
                  <UIInput
                    aria-label={t('shell.filterApps', undefined, 'Filter apps')}
                    placeholder={t('shell.filterApps', undefined, 'Filter apps')}
                    allowClear
                    prefix={<Search size={15} strokeWidth={1.7} aria-hidden="true" />}
                    value={filterQuery}
                    onChange={(value) => setFilterQuery(value)}
                  />
                </div>
              )}

              {filteredPinned.length > 0 && (
                <div className={styles.sheetSection} role="menu" aria-label={t('shell.pinnedApps', undefined, 'Pinned apps')}>
                  <div className={styles.sheetSectionHeader}>
                    <span className={styles.sheetSectionLabel}>{t('shell.pinned', undefined, 'Pinned')}</span>
                    {canReorderPinned && (
                      <span className={styles.sheetSectionHint}>{t('shell.dragToReorder', undefined, 'Drag to reorder')}</span>
                    )}
                  </div>
                  <div ref={pinnedGridRef} className={styles.pinnedGrid}>
                    {filteredPinned.map((item, idx) => {
                      const isActive = containsItem(item, activeRailKey);
                      const dest = item.path ?? firstPath(item);
                      const isDragging = dragState?.key === item.key;
                      const isDropTarget = Boolean(
                        dragState && dragState.key !== item.key && dragState.overIndex === idx,
                      );
                      const tileStyle: React.CSSProperties | undefined = isDragging
                        ? { transform: `translate3d(${dragState.dx}px, ${dragState.dy}px, 0)` }
                        : undefined;
                      return (
                        <div
                          key={item.key}
                          data-pin-key={item.key}
                          style={tileStyle}
                          className={[
                            styles.pinnedTile,
                            isActive && styles.pinnedTileActive,
                            isDragging && styles.pinnedTileDragging,
                            isDropTarget && styles.pinnedTileDropTarget,
                          ]
                            .filter(Boolean)
                            .join(' ')}
                        >
                          {canReorderPinned && (
                            <button
                              type="button"
                              data-dnd-handle="true"
                              data-testid={`pin-drag-handle-${item.key}`}
                              aria-label={t('shell.reorderItem', { label: item.label }, 'Reorder {label}')}
                              className={styles.pinDragHandle}
                              onPointerDown={(event) => handlePinDragStart(event, item.key, idx)}
                            >
                              <GripVertical size={14} strokeWidth={1.8} aria-hidden="true" />
                            </button>
                          )}
                          <button
                            type="button"
                            role="menuitem"
                            aria-label={item.label}
                            aria-current={isActive ? 'page' : undefined}
                            className={[
                              styles.pinnedTileButton,
                              canReorderPinned && styles.pinnedTileButtonWithHandle,
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            onClick={() => {
                              if (suppressTileClickRef.current) {
                                return;
                              }
                              if (dest) {
                                navigateAndClose(dest);
                              }
                            }}
                          >
                            <span className={styles.pinnedTileIcon}>
                              <RailIcon item={item} />
                              {item.attentionLabel && <span className={styles.attentionDot} aria-hidden="true" />}
                            </span>
                            <span className={styles.pinnedTileLabel}>{item.label}</span>
                          </button>
                          {renderActionsButton(item)}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div role="menu" aria-label={t('shell.allApps', undefined, 'All apps')} className={styles.sheetStack}>
                {normalizedFilter && filteredApps.length === 0 && filteredPinned.length === 0 ? (
                  <div className={styles.emptyFilter}>{t('shell.noMatchingApps', undefined, 'No matching apps')}</div>
                ) : (
                  renderEntries(filteredApps, normalizedFilter)
                )}
              </div>

              {panelFooter && <div className={styles.panelFooter}>{panelFooter}</div>}
            </>
          ) : (
            <div role="menu" aria-label={t('shell.workspaceSections', undefined, 'Workspace sections')} className={styles.groupedList}>
              {workspaceSections.map((item) => {
                const dest = item.path ?? firstPath(item);
                const isActive =
                  currentLeaf?.key === item.key ||
                  activeRailKey === item.key ||
                  Boolean(currentLeaf && containsItem(item, currentLeaf.key));
                return (
                  <div key={item.key} className={styles.groupedItem}>
                    <button
                      type="button"
                      role="menuitem"
                      aria-label={item.label}
                      aria-current={isActive ? 'page' : undefined}
                      className={`${styles.linkButton} ${styles.linkButtonNoActions}`}
                      onClick={() => {
                        if (dest) {
                          navigateAndClose(dest);
                        }
                      }}
                    >
                      <span className={styles.linkIconWell}>
                        <RailIcon item={item} />
                      </span>
                      <span className={styles.linkLabel}>{item.label}</span>
                      <span className={styles.chevron} aria-hidden="true">
                        <ChevronRight size={15} />
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </UIDrawer>

      {/* Focused Account & System Sheet (no duplicated app/workspace trees or project switcher) */}
      <UIDrawer
        title={t('shell.account', undefined, 'Account')}
        placement="bottom"
        height="auto"
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        mobileBottomSheet
      >
        <div data-testid="studio-menu-drawer" className={styles.sheetStack}>
          <div className={styles.menuAccountCard}>
            <div className={styles.menuAccountRow}>
              <span className={styles.menuAvatar} aria-hidden="true">{userInitial}</span>
              <div className={styles.menuAccountInfo}>
                <div className={styles.menuAccountName}>{userName}</div>
                <div className={styles.menuAccountMeta}>{t('shell.accountMeta', undefined, 'Studio preferences & account')}</div>
              </div>
            </div>
          </div>

          {menuTopLevelLinks.length > 0 && (
            <div className={styles.sheetSection} role="menu" aria-label={t('shell.workspaceSections', undefined, 'Workspace sections')}>
              <div className={styles.groupedList}>
                {menuTopLevelLinks.map((item) => {
                  const dest = item.path ?? firstPath(item);
                  const isActive =
                    activeRailKey === item.key ||
                    Boolean(currentLeaf && containsItem(item, currentLeaf.key));
                  return (
                    <div key={item.key} className={styles.groupedItem}>
                      <button
                        type="button"
                        role="menuitem"
                        aria-label={item.label}
                        aria-current={isActive ? 'page' : undefined}
                        className={`${styles.linkButton} ${styles.linkButtonNoActions}`}
                        onClick={() => {
                          if (dest) {
                            navigateAndClose(dest);
                          }
                        }}
                      >
                        <span className={styles.linkIconWell}>
                          <RailIcon item={item} />
                        </span>
                        <span className={styles.linkLabel}>{item.label}</span>
                        <span className={styles.chevron} aria-hidden="true">
                          <ChevronRight size={15} />
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className={styles.groupedList}>
            <div className={styles.groupedItem}>
              <button
                type="button"
                className={`${styles.linkButton} ${styles.linkButtonNoActions}`}
                onClick={() => navigateAndClose('/settings')}
              >
                <span className={styles.linkIconWell}>
                  <Settings2 size={15} strokeWidth={1.75} aria-hidden="true" />
                </span>
                <span className={styles.linkLabel}>{t('shell.appearanceAndSettings', undefined, 'Appearance & Settings')}</span>
                <span className={styles.chevron} aria-hidden="true">
                  <ChevronRight size={15} />
                </span>
              </button>
            </div>
            <div className={styles.groupedItem}>
              <button
                type="button"
                className={`${styles.linkButton} ${styles.linkButtonNoActions}`}
                onClick={() => navigateAndClose('/settings/navigation')}
              >
                <span className={styles.linkIconWell}>
                  <PanelsTopLeft size={15} strokeWidth={1.75} aria-hidden="true" />
                </span>
                <span className={styles.linkLabel}>{t('shell.customizeNavigation', undefined, 'Customize navigation')}</span>
                <span className={styles.chevron} aria-hidden="true">
                  <ChevronRight size={15} />
                </span>
              </button>
            </div>
          </div>

          <div className={styles.groupedList}>
            {profileItems?.map((entry) => {
              if (!isActionMenuObject(entry) || !entry.label) {
                return null;
              }
              const keyStr = String(entry.key ?? '');
              if (keyStr === 'settings' || keyStr === 'shortcuts') {
                return null;
              }
              const isDanger = Boolean(entry.danger);
              const handleClick = () => {
                setMenuOpen(false);
                entry.onClick?.({
                  key: keyStr,
                  keyPath: [keyStr],
                  domEvent: undefined as never,
                  item: undefined as never,
                });
              };
              return (
                <div key={keyStr} className={styles.groupedItem}>
                  <button
                    type="button"
                    className={[styles.linkButton, styles.linkButtonNoActions, isDanger && styles.dangerLink]
                      .filter(Boolean)
                      .join(' ')}
                    onClick={handleClick}
                  >
                    <span className={styles.linkIconWell}>
                      {isDanger ? <LogOut size={15} strokeWidth={1.75} aria-hidden="true" /> : <User size={15} strokeWidth={1.75} aria-hidden="true" />}
                    </span>
                    <span className={styles.linkLabel}>{entry.label}</span>
                  </button>
                </div>
              );
            })}
            <div className={styles.groupedItem}>
              <a
                className={styles.helpLink}
                href="https://github.com/kb-labs"
                target="_blank"
                rel="noreferrer"
                onClick={(event) => {
                  if (hostBridge.isNative) {
                    event.preventDefault();
                    void hostBridge.openExternal('https://github.com/kb-labs');
                  }
                }}
              >
                <span className={styles.linkIconWell}>
                  <CircleHelp size={15} strokeWidth={1.75} aria-hidden="true" />
                </span>
                <span>{t('shell.help', undefined, 'Help')}</span>
              </a>
            </div>
          </div>
        </div>
      </UIDrawer>

      {/* Mobile Bottom Action Sheet for app row ••• actions (replaces floating UIDropdown) */}
      <UIDrawer
        title={actionTarget?.label ?? t('shell.actions', undefined, 'Actions')}
        placement="bottom"
        height="auto"
        open={Boolean(actionTarget)}
        onClose={() => setActionTarget(null)}
        mobileBottomSheet
      >
        <div
          data-testid="studio-action-sheet"
          role="menu"
          aria-label={actionTarget
            ? t('shell.itemActions', { label: actionTarget.label }, '{label} actions')
            : t('shell.actions', undefined, 'Actions')}
          className={styles.sheetStack}
        >
          {actionTarget?.pinned && canReorderPinned && actionPinnedIndex !== -1 && (
            <div className={styles.groupedList}>
              {actionPinnedIndex > 0 && (
                <div className={styles.groupedItem}>
                  <button
                    type="button"
                    role="menuitem"
                    className={`${styles.linkButton} ${styles.linkButtonNoActions} ${styles.actionSheetBtn}`}
                    onClick={() => {
                      movePinnedByDelta(actionTarget.key, -1);
                      setActionTarget(null);
                    }}
                  >
                    <span className={styles.linkIconWell}>
                      <ArrowUp size={15} strokeWidth={1.75} aria-hidden="true" />
                    </span>
                    <span className={styles.linkLabel}>{t('shell.moveEarlier', undefined, 'Move earlier')}</span>
                  </button>
                </div>
              )}
              {actionPinnedIndex < allAppsKeys.length - 1 && (
                <div className={styles.groupedItem}>
                  <button
                    type="button"
                    role="menuitem"
                    className={`${styles.linkButton} ${styles.linkButtonNoActions} ${styles.actionSheetBtn}`}
                    onClick={() => {
                      movePinnedByDelta(actionTarget.key, 1);
                      setActionTarget(null);
                    }}
                  >
                    <span className={styles.linkIconWell}>
                      <ArrowDown size={15} strokeWidth={1.75} aria-hidden="true" />
                    </span>
                    <span className={styles.linkLabel}>{t('shell.moveLater', undefined, 'Move later')}</span>
                  </button>
                </div>
              )}
            </div>
          )}
          {actionTarget?.actions && renderActionItems(actionTarget.actions)}
        </div>
      </UIDrawer>
    </>
  );
}

export function KBMobileShell({ sidebarProps, children }: KBMobileShellProps) {
  return (
    <div className={styles.root}>
      <KBMobileChrome sidebarProps={sidebarProps} />
      <main className={styles.content}>{children}</main>
    </div>
  );
}
