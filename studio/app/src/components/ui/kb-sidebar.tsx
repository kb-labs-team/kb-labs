import * as React from 'react';
import { Layout, type MenuProps } from 'antd';
import { UIDropdown, UITooltip } from '@kb-labs/studio-ui-kit';
import {
  AudioLines, Blocks, CircleGauge, CircleHelp, LayoutGrid, PanelsTopLeft,
  PanelLeftClose, PanelLeftOpen,
  Search, Settings2, ShieldCheck, Workflow, type LucideIcon,
} from 'lucide-react';
import { KBNotificationBell, type KBNotificationBellProps } from './kb-notification-bell';
import styles from './kb-sidebar.module.css';
import { readNavigationHistory, writeNavigationHistory } from '../../utils/navigation-history';

const { Sider: AntSider } = Layout;

export interface NavigationItem {
  key: string;
  label: string;
  icon?: React.ReactNode;
  path?: string;
  children?: NavigationItem[];
  type?: 'group' | 'divider';
  attentionLabel?: string;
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
  profileMenuItems?: MenuProps['items'];
  userAvatar?: string;
  userName?: string;
  onOpenSearch?: () => void;
  projectSelector?: (collapsed: boolean) => React.ReactNode;
  contextPanel?: React.ReactNode;
  contextKey?: string;
  notifications?: KBNotificationBellProps['notifications'];
  pendingRequests?: KBNotificationBellProps['pendingRequests'];
  unreadNotificationsCount?: number;
  onMarkNotificationAsRead?: KBNotificationBellProps['onMarkAsRead'];
  onMarkAllNotificationsAsRead?: KBNotificationBellProps['onMarkAllAsRead'];
  onClearAllNotifications?: KBNotificationBellProps['onClearAll'];
  onClearNotification?: KBNotificationBellProps['onClearNotification'];
  onNotificationClick?: KBNotificationBellProps['onNotificationClick'];
}

const railIcons: Record<string, LucideIcon> = {
  home: PanelsTopLeft, plugins: LayoutGrid, apps: Blocks, workflows: Workflow,
  observability: AudioLines, admin: ShieldCheck, settings: Settings2,
};

function RailIcon({ item }: { item: NavigationItem }) {
  if (item.icon) return <>{item.icon}</>;
  const Icon = railIcons[item.key] ?? CircleGauge;
  return <Icon size={17} strokeWidth={1.6} aria-hidden="true" />;
}

function firstPath(item: NavigationItem): string | undefined {
  if (item.path) return item.path;
  for (const child of item.children ?? []) {
    const path = firstPath(child);
    if (path) return path;
  }
}

function findItem(items: NavigationItem[], key?: string): NavigationItem | undefined {
  for (const item of items) {
    if (item.key === key) { return item; }
    const child = findItem(item.children ?? [], key);
    if (child) { return child; }
  }
}

function containsItem(item: NavigationItem, key?: string): boolean {
  return Boolean(findItem([item], key));
}

function findCurrent(items: NavigationItem[], path?: string): NavigationItem[] {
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

export function KBSidebar({
  items, collapsed: controlledCollapsed, onCollapse, width = 261, collapsedWidth = 50,
  currentPath, currentUrl, scope, onNavigate, onLogout, profileMenuItems, userAvatar, userName = 'User',
  onOpenSearch, projectSelector, contextPanel, contextKey, notifications = [], pendingRequests,
  unreadNotificationsCount = 0, onMarkNotificationAsRead, onMarkAllNotificationsAsRead,
  onClearAllNotifications, onClearNotification, onNotificationClick,
}: KBSidebarProps) {
  const [internalCollapsed, setInternalCollapsed] = React.useState(false);
  const [profileOpen, setProfileOpen] = React.useState(false);
  const [sectionOverride, setSectionOverride] = React.useState<{ key: string; url?: string }>();
  const collapsed = controlledCollapsed ?? internalCollapsed;
  const setCollapsed = (value: boolean) => {
    if (controlledCollapsed === undefined) { setInternalCollapsed(value); }
    onCollapse?.(value);
  };

  const current = React.useMemo(() => findCurrent(items, currentPath), [items, currentPath]);
  const railItems = items.filter(item => item.key !== 'admin' && item.key !== 'settings');
  const settingsItems = items.filter(item => item.key === 'admin' || item.key === 'settings');
  const currentLeaf = current[current.length - 1];
  const selectedUrl = currentUrl ?? currentPath;
  const override = sectionOverride?.url === selectedUrl ? sectionOverride?.key : undefined;
  const section = findItem(items, override ?? contextKey) ?? current[0] ?? items[0];
  const panelTitle = section?.label ?? '';
  const activeRailKey = section?.key;

  // Remember only previously matched destinations, never a hidden or revoked entry.
  const history = React.useRef(new Map<string, { key: string; url: string }>());
  React.useEffect(() => {
    if (selectedUrl && currentLeaf && current[0]?.key === activeRailKey) {
      const destination = { key: currentLeaf.key, url: selectedUrl };
      history.current.set(JSON.stringify([scope, activeRailKey]), destination);
      if (activeRailKey) { writeNavigationHistory(undefined, scope, activeRailKey, destination); }
    }
  }, [scope, activeRailKey, current, currentLeaf, selectedUrl]);

  const selectRail = (item: NavigationItem) => {
    if (item.key === 'apps') {
      setSectionOverride({ key: item.key, url: selectedUrl });
      if (collapsed) { setCollapsed(false); }
      return;
    }
    setSectionOverride(undefined);
    const previous = history.current.get(JSON.stringify([scope, item.key])) ?? readNavigationHistory(undefined, scope, item.key);
    const match = previous && findCurrent([item], previous.url.split(/[?#]/)[0]);
    const path = previous && match?.at(-1)?.key === previous.key ? previous.url : firstPath(item);
    if (path && path !== selectedUrl) onNavigate?.(path);
    if (collapsed) setCollapsed(false);
  };

  const railButton = (item: NavigationItem) => (
    <UITooltip key={item.key} title={item.label} placement="right" trigger={['hover', 'focus']}>
      <button type="button" role="menuitem" aria-label={item.label}
        aria-current={containsItem(item, activeRailKey) ? 'page' : undefined}
        aria-description={item.attentionLabel}
        className={[styles.railButton, containsItem(item, activeRailKey) && styles.railButtonActive].filter(Boolean).join(' ')}
        onClick={() => selectRail(item)}>
        <RailIcon item={item} />
        {item.attentionLabel && <span className={styles.attentionIndicator} aria-hidden="true" />}
      </button>
    </UITooltip>
  );

  const renderLinks = (entries: NavigationItem[], depth = 0): React.ReactNode => entries.map(item => {
    if (item.type === 'divider') { return <div key={item.key} className={styles.panelDivider} />; }
    if (item.type === 'group' || item.children?.length) {
      return <div key={item.key} className={styles.linkGroup}>
        {item.path
          ? <button type="button" role="menuitem" aria-label={item.label} className={styles.panelLink}
              aria-current={currentLeaf?.key === item.key ? 'page' : undefined}
              onClick={() => { setSectionOverride(undefined); onNavigate?.(item.path!); }}>{item.label}</button>
          : <div className={styles.groupLabel}>{item.label}</div>}
        <div className={depth > 0 ? styles.nestedLinks : undefined}>{renderLinks(item.children ?? [], depth + 1)}</div>
      </div>;
    }
    return <button key={item.key} type="button" role="menuitem" aria-label={item.label} className={styles.panelLink}
      aria-current={currentLeaf?.key === item.key ? 'page' : undefined}
      onClick={() => { setSectionOverride(undefined); if (item.path) { onNavigate?.(item.path); } }}>
      {item.icon && <span className={styles.panelLinkIcon}>{item.icon}</span>}
      <span>{item.label}</span>
    </button>;
  });

  const profileItems: MenuProps['items'] = profileMenuItems || [
    { key: 'settings', label: 'Settings', onClick: () => onNavigate?.('/settings') },
    ...(onLogout ? [{ key: 'logout', label: 'Logout', danger: true, onClick: onLogout }] : []),
  ];
  const hasNotifications = onMarkNotificationAsRead && onMarkAllNotificationsAsRead &&
    onClearAllNotifications && onClearNotification;

  return <AntSider collapsible collapsed={collapsed} width={width} collapsedWidth={collapsedWidth}
    trigger={null} className={styles.sider} theme="light">
    <div className={styles.sidebarBody}>
      <div className={styles.rail}>
        {projectSelector && <div className={styles.projectHeader}>{projectSelector(true)}</div>}
        {collapsed && <UITooltip title="Expand sidebar" placement="right" trigger={['hover', 'focus']}>
          <button type="button" className={styles.railButton} aria-label="Expand sidebar" onClick={() => setCollapsed(false)}>
            <PanelLeftOpen size={16} strokeWidth={1.6} />
          </button>
        </UITooltip>}
        {onOpenSearch && <UITooltip title="Search ⌘K" placement="right" trigger={['hover', 'focus']}>
          <button type="button" aria-label="Search ⌘K" className={styles.railButton} onClick={onOpenSearch}>
            <Search size={17} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </UITooltip>}
        <div className={styles.railDivider} />
        <nav className={styles.railScroll} aria-label="Workspace navigation">
          <div role="menu" aria-label="Workspace">{railItems.map(railButton)}</div>
        </nav>
        <div className={styles.railFooter}>
          {hasNotifications && <div className={styles.bellWrap}>
            <KBNotificationBell pendingRequests={pendingRequests} notifications={notifications} unreadCount={unreadNotificationsCount}
              onMarkAsRead={onMarkNotificationAsRead!} onMarkAllAsRead={onMarkAllNotificationsAsRead!}
              onClearAll={onClearAllNotifications!} onClearNotification={onClearNotification!}
              onNotificationClick={onNotificationClick} />
          </div>}
          <div role="menu" aria-label="Administration and settings">{settingsItems.map(railButton)}</div>
          <UIDropdown menu={{ items: profileItems }} placement="topLeft" trigger={['click']}
            open={profileOpen} onOpenChange={setProfileOpen}>
            <UITooltip title={userName} placement="right" trigger={['hover', 'focus']} open={profileOpen ? false : undefined}>
              <button type="button" className={styles.avatarButton} aria-label={`Profile menu: ${userName}`}>
                {userAvatar ? <img src={userAvatar} alt="" /> : <span>{userName.charAt(0).toUpperCase()}</span>}
              </button>
            </UITooltip>
          </UIDropdown>
        </div>
      </div>
      { !collapsed && <section className={styles.panel} aria-label={panelTitle}>
        <div className={styles.panelHeader}>
          <span>{panelTitle}</span>
          <button type="button" className={styles.panelToggle} aria-label="Collapse sidebar"
            title="Collapse sidebar" onClick={() => setCollapsed(true)}>
            <PanelLeftClose size={16} strokeWidth={1.6} />
          </button>
        </div>
        <div className={styles.panelScroll} key={activeRailKey}>
          {(activeRailKey === contextKey ? contextPanel : undefined) ?? (
            <div role="menu" aria-label={panelTitle}>
              {renderLinks(section?.children ?? (section?.path ? [section] : []))}
            </div>
          )}
        </div>
        <a className={styles.helpLink} href="https://github.com/kb-labs" target="_blank" rel="noreferrer">
          <CircleHelp size={16} strokeWidth={1.6} /> Help
        </a>
      </section>}
    </div>
  </AntSider>;
}
