import * as React from 'react';
import { Link } from 'react-router-dom';
import { Layout as AntLayout } from 'antd';
import { ArrowLeft, Search } from 'lucide-react';
import { UIKbd } from '@kb-labs/studio-ui-kit';
import { useActiveShellBack, useLocale, useViewport } from '@kb-labs/studio-hooks';
import { formatShortcut } from '@/utils/hotkeys';
import {
  findCurrent,
  findItem,
  KBSidebar,
  shouldAutoCollapsePanel,
  type KBSidebarProps,
  type NavigationItem,
} from './kb-sidebar';
import { KBMobileChrome } from './kb-mobile-shell';
import { resolveShellBack } from './resolve-shell-back';
import styles from './kb-page-layout.module.css';

export interface KBPageLayoutProps {
  sidebarProps: Omit<KBSidebarProps, 'collapsed' | 'onCollapse'>;
  sidebarCollapsed?: boolean;
  onSidebarCollapse?: (collapsed: boolean) => void;
  breadcrumbTitle?: string;
  children?: React.ReactNode;
}

function normalizePath(path: string | undefined): string {
  if (!path) {
    return '';
  }
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? '';
  return withoutQuery.length > 1 ? withoutQuery.replace(/\/+$/, '') : withoutQuery;
}

function isGlobalScopePath(currentPath: string | undefined): boolean {
  const path = normalizePath(currentPath);
  if (!path) {
    return false;
  }
  if (path === '/settings/access' || path.startsWith('/settings/access/')) {
    return false;
  }
  return (
    path === '/admin/platform' ||
    path.startsWith('/admin/platform/') ||
    path === '/admin/api-routes' ||
    path.startsWith('/admin/api-routes/') ||
    path === '/account' ||
    path.startsWith('/account/') ||
    path === '/settings' ||
    path.startsWith('/settings/')
  );
}

export function KBPageLayout({
  sidebarProps,
  sidebarCollapsed,
  onSidebarCollapse,
  breadcrumbTitle,
  children,
}: KBPageLayoutProps) {
  const { isMobile, isTablet } = useViewport();
  const { t } = useLocale();
  const [internalCollapsed, setInternalCollapsed] = React.useState(false);
  const [sectionCollapseOverride, setSectionCollapseOverride] = React.useState<{
    key?: string;
    collapsed: boolean;
  } | null>(null);
  const [tabletOverlayOpen, setTabletOverlayOpen] = React.useState(false);

  const current = React.useMemo(
    () => findCurrent(sidebarProps.items, sidebarProps.currentPath),
    [sidebarProps.items, sidebarProps.currentPath],
  );
  const activeSection = findItem(sidebarProps.items, sidebarProps.contextKey) ?? current[0] ?? sidebarProps.items[0];
  const sectionKey = activeSection?.key;
  const currentLeaf = current[current.length - 1];
  const barSectionTitle = breadcrumbTitle ?? activeSection?.label ?? t('shell.studio', undefined, 'Studio');
  const barLeafTitle = !breadcrumbTitle && currentLeaf?.label && currentLeaf.label !== barSectionTitle
    ? currentLeaf.label
    : undefined;
  const activeBack = useActiveShellBack();
  const shellBack = React.useMemo(
    () =>
      resolveShellBack(activeBack, sidebarProps.currentPath ?? '', currentLeaf, {
        back: t('common.back', undefined, 'Back'),
        backTo: (label) => t('shell.backTo', { label }, 'Back to {label}'),
      }),
    [activeBack, sidebarProps.currentPath, currentLeaf, t],
  );

  const autoCollapse = React.useMemo(
    () =>
      shouldAutoCollapsePanel({
        items: sidebarProps.items,
        currentPath: sidebarProps.currentPath,
        contextKey: sidebarProps.contextKey,
        hasContextPanel: Boolean(sidebarProps.hasContextPanel ?? sidebarProps.contextPanel),
      }),
    [
      sidebarProps.items,
      sidebarProps.currentPath,
      sidebarProps.contextKey,
      sidebarProps.hasContextPanel,
      sidebarProps.contextPanel,
    ],
  );

  const userOverrideForSection =
    sectionCollapseOverride && sectionCollapseOverride.key === sectionKey
      ? sectionCollapseOverride.collapsed
      : undefined;

  const collapsed =
    sidebarCollapsed !== undefined
      ? sidebarCollapsed
      : userOverrideForSection !== undefined
        ? userOverrideForSection
        : autoCollapse
          ? true
          : internalCollapsed;

  const setCollapsed = React.useCallback(
    (newCollapsed: boolean) => {
      if (sidebarCollapsed === undefined) {
        setInternalCollapsed(newCollapsed);
        setSectionCollapseOverride({ key: sectionKey, collapsed: newCollapsed });
      }
      onSidebarCollapse?.(newCollapsed);
    },
    [sidebarCollapsed, onSidebarCollapse, sectionKey],
  );

  React.useEffect(() => {
    const onStudioCommand = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string }>).detail;
      if (detail?.id !== 'toggle-sidebar') {
        return;
      }
      if (isTablet) {
        setTabletOverlayOpen((prev) => !prev);
      } else if (!isMobile) {
        setCollapsed(!collapsed);
      }
    };
    window.addEventListener('kb-studio:command', onStudioCommand);
    return () => window.removeEventListener('kb-studio:command', onStudioCommand);
  }, [isTablet, isMobile, collapsed, setCollapsed]);

  const collapsedWidth = sidebarProps.collapsedWidth || 50;
  const sidebarWidth = isTablet
    ? collapsedWidth
    : collapsed
      ? collapsedWidth
      : (sidebarProps.width || 261);

  return (
    <AntLayout className={isMobile ? styles.mobileLayout : styles.layout}>
      {!isMobile && (
        <KBSidebar
          {...sidebarProps}
          collapsed={isTablet ? !tabletOverlayOpen : collapsed}
          onCollapse={isTablet ? (next) => setTabletOverlayOpen(!next) : setCollapsed}
          overlayPanel={isTablet}
        />
      )}
      <AntLayout
        className={isMobile ? styles.mobileMainShell : styles.mainShell}
        style={
          isMobile
            ? undefined
            : {
                marginLeft: sidebarWidth,
                transition: 'margin-left var(--motion-normal) var(--ease-out)',
              }
        }
      >
        {isMobile ? (
          <KBMobileChrome sidebarProps={sidebarProps} />
        ) : (
          <header className={styles.workspaceBar} data-testid="studio-workspace-bar">
            <div className={styles.workspaceBarLeft}>
              {shellBack && (
                <>
                  {shellBack.onBack ? (
                    <button
                      type="button"
                      className={styles.workspaceBackButton}
                      aria-label={shellBack.label}
                      title={shellBack.label}
                      data-testid="studio-shell-back"
                      onClick={shellBack.onBack}
                    >
                      <ArrowLeft size={14} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  ) : shellBack.to ? (
                    <Link
                      to={shellBack.to}
                      className={styles.workspaceBackButton}
                      aria-label={shellBack.label}
                      title={shellBack.label}
                      data-testid="studio-shell-back"
                    >
                      <ArrowLeft size={14} strokeWidth={1.8} aria-hidden="true" />
                    </Link>
                  ) : null}
                  <span className={styles.workspaceBackDivider} aria-hidden="true" />
                </>
              )}
              <span className={styles.workspaceBarSection}>{barSectionTitle}</span>
              {barLeafTitle && (
                <>
                  <span className={styles.workspaceBarSlash} aria-hidden="true">/</span>
                  <span className={styles.workspaceBarLeaf}>{barLeafTitle}</span>
                </>
              )}
              {sidebarProps.barProjectSelector && !isGlobalScopePath(sidebarProps.currentPath) && (
                <>
                  <span className={styles.workspaceBarSlash} aria-hidden="true">/</span>
                  {sidebarProps.barProjectSelector()}
                </>
              )}
            </div>
            {sidebarProps.onOpenSearch && (() => {
              const shortcut = formatShortcut('commandPalette');
              return (
                <button
                  type="button"
                  className={styles.workspaceSearchButton}
                  aria-label={t('shell.searchShortcut', { shortcut }, 'Search {shortcut}')}
                  onClick={sidebarProps.onOpenSearch}
                >
                  <Search size={13} strokeWidth={1.7} aria-hidden="true" />
                  <span>{t('common.search', undefined, 'Search')}</span>
                  <UIKbd size="sm">{shortcut}</UIKbd>
                </button>
              );
            })()}
          </header>
        )}
        <main className={isMobile ? styles.mobileContent : styles.content}>{children}</main>
      </AntLayout>
    </AntLayout>
  );
}

export type { KBSidebarProps, NavigationItem };
