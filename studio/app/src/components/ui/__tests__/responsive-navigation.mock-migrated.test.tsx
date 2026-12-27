/** @vitest-environment jsdom */
/**
 * Migrated from e2e/studio/fixture-cases/responsive-navigation.spec.ts.
 * Covers @S-395.1, @S-395.2, @S-395.3, @S-395.4, @S-395.5, and @S-395.8
 * against real KBMobileChrome and KBSidebar components without browser route mocking.
 * Note: Viewport CSS horizontal overflow (@S-395.6) and touch-drag pixel physics
 * (@S-395.7) require a real browser layout engine and cannot be faithfully asserted in jsdom.
 */
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { KBMobileChrome } from '@/components/ui/kb-mobile-shell';
import { KBSidebar, type NavigationItem } from '@/components/ui/kb-sidebar';

function makeMobileItems(overrides: {
  alphaPinned?: boolean;
  betaPinned?: boolean;
  onPinAlpha?: () => void;
} = {}): NavigationItem[] {
  const alpha: NavigationItem = {
    key: 'plugin-alpha',
    label: 'Alpha',
    path: '/p/alpha',
    pinned: overrides.alphaPinned,
    actions: [
      {
        key: 'pin',
        label: overrides.alphaPinned ? 'Unpin from sidebar' : 'Pin to sidebar',
        onClick: () => overrides.onPinAlpha?.(),
      },
    ],
  };
  const beta: NavigationItem = {
    key: 'plugin-beta',
    label: 'Beta',
    path: '/p/beta',
    pinned: overrides.betaPinned,
  };
  const gamma: NavigationItem = {
    key: 'plugin-gamma',
    label: 'Gamma',
    path: '/p/gamma',
  };

  return [
    {
      key: 'home',
      label: 'Home',
      children: [
        { key: 'dashboard', label: 'Dashboard', path: '/' },
        { key: 'activity', label: 'Activity', path: '/activity' },
      ],
    },
    ...(overrides.alphaPinned ? [alpha] : []),
    ...(overrides.betaPinned ? [beta] : []),
    {
      key: 'apps',
      label: 'Apps',
      children: [
        {
          key: 'section-work',
          label: 'Work',
          type: 'group',
          children: [alpha, beta, gamma],
        },
      ],
    },
  ];
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('responsive-navigation (migrated from fixture-cases/responsive-navigation.spec.ts)', () => {
  // case: S-395.1
  it('renders mobile top context bar, bottom bar, project trigger, search button, and notifications control', () => {
    render(
      <MemoryRouter>
        <KBMobileChrome
          sidebarProps={{
            items: makeMobileItems(),
            currentPath: '/',
            onNavigate: vi.fn(),
            onOpenSearch: vi.fn(),
            mobileProjectSelector: () => <button type="button">Active project: demo</button>,
            notifications: [],
            unreadNotificationsCount: 0,
            onMarkNotificationAsRead: vi.fn(),
            onMarkAllNotificationsAsRead: vi.fn(),
            onClearAllNotifications: vi.fn(),
            onClearNotification: vi.fn(),
          }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByTestId('studio-mobile-topbar')).toBeTruthy();
    expect(screen.getByTestId('studio-mobile-bottom-bar')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Active project/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Search' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Notifications/i })).toBeTruthy();
  });

  // case: S-395.2
  it('places pinned apps in the mobile bottom bar and Pinned apps menu while excluding unpinned apps', () => {
    render(
      <MemoryRouter>
        <KBMobileChrome
          sidebarProps={{
            items: makeMobileItems({ alphaPinned: true, betaPinned: true }),
            currentPath: '/',
            onNavigate: vi.fn(),
          }}
        />
      </MemoryRouter>,
    );

    const bottomBar = screen.getByTestId('studio-mobile-bottom-bar');
    expect(within(bottomBar).getByRole('button', { name: 'Alpha' })).toBeTruthy();
    expect(within(bottomBar).getByRole('button', { name: 'Beta' })).toBeTruthy();
    expect(within(bottomBar).queryByRole('button', { name: 'Gamma' })).toBeNull();

    fireEvent.click(within(bottomBar).getByRole('button', { name: 'Apps' }));
    const appsSheet = screen.getByTestId('studio-apps-sheet');
    const pinnedMenu = within(appsSheet).getByRole('menu', { name: 'Pinned apps' });
    expect(within(pinnedMenu).getByRole('menuitem', { name: 'Alpha' })).toBeTruthy();
    expect(within(pinnedMenu).getByRole('menuitem', { name: 'Beta' })).toBeTruthy();
  });

  // case: S-395.3
  it('opens mobile contextual drawer and auto-closes it when currentPath changes', () => {
    const items: NavigationItem[] = [
      ...makeMobileItems(),
      {
        key: 'plugin-agents',
        label: 'Agents',
        path: '/p/agents',
        children: [{ key: 'agents.chat', label: 'Agents', path: '/p/agents' }],
      },
    ];

    const { rerender } = render(
      <MemoryRouter>
        <KBMobileChrome
          sidebarProps={{
            items,
            currentPath: '/p/agents',
            contextKey: 'plugin-agents',
            renderContextPanel: (close) => (
              <div role="menu" aria-label="Agents">
                <button type="button" role="menuitem" onClick={close}>
                  Agents
                </button>
              </div>
            ),
            onNavigate: vi.fn(),
          }}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId('studio-context-trigger'));
    const drawerBody = screen.getByTestId('studio-context-drawer-body');
    expect(within(drawerBody).getByRole('menuitem', { name: 'Agents' })).toBeTruthy();

    // Auto-close on route transition
    rerender(
      <MemoryRouter>
        <KBMobileChrome
          sidebarProps={{
            items,
            currentPath: '/',
            contextKey: 'home',
            onNavigate: vi.fn(),
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('studio-context-drawer-body')).toBeNull();
  });

  // case: S-395.4
  it('opens tablet overlay panel beside the docked rail and closes it on Escape', () => {
    function TabletHarness() {
      const [collapsed, setCollapsed] = React.useState(true);
      return (
        <KBSidebar
          items={makeMobileItems()}
          currentPath="/"
          overlayPanel
          collapsed={collapsed}
          onCollapse={setCollapsed}
          onNavigate={vi.fn()}
        />
      );
    }

    render(<TabletHarness />);
    expect(screen.queryByTestId('studio-tablet-overlay-panel')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(screen.getByTestId('studio-tablet-overlay-panel')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('studio-tablet-overlay-panel')).toBeNull();
  });

  // case: S-395.5
  it('exposes app actions through the mobile action sheet without hover', () => {
    const onPinAlpha = vi.fn();
    render(
      <MemoryRouter>
        <KBMobileChrome
          sidebarProps={{
            items: makeMobileItems({ onPinAlpha }),
            currentPath: '/',
            onNavigate: vi.fn(),
          }}
        />
      </MemoryRouter>,
    );

    fireEvent.click(within(screen.getByTestId('studio-mobile-bottom-bar')).getByRole('button', { name: 'Apps' }));
    const appsSheet = screen.getByTestId('studio-apps-sheet');
    fireEvent.click(within(appsSheet).getByRole('button', { name: 'More actions for Alpha' }));

    const actionSheet = screen.getByTestId('studio-action-sheet');
    const pinItem = within(actionSheet).getByRole('menuitem', { name: 'Pin to sidebar' });
    fireEvent.click(pinItem);
    expect(onPinAlpha).toHaveBeenCalledOnce();
  });

  // case: S-395.8
  it('switches unified mobile hub between Apps and Workspace and reorders pinned apps via accessible controls', () => {
    const onReorderPinned = vi.fn();
    render(
      <MemoryRouter>
        <KBMobileChrome
          sidebarProps={{
            items: makeMobileItems({ alphaPinned: true, betaPinned: true }),
            currentPath: '/',
            onNavigate: vi.fn(),
            onReorderPinned,
          }}
        />
      </MemoryRouter>,
    );

    fireEvent.click(within(screen.getByTestId('studio-mobile-bottom-bar')).getByRole('button', { name: 'Apps' }));
    const appsSheet = screen.getByTestId('studio-apps-sheet');

    // Switch to Workspace tab and back to Apps
    fireEvent.click(within(appsSheet).getByText('Workspace'));
    expect(within(appsSheet).getByRole('menu', { name: 'Workspace sections' })).toBeTruthy();
    fireEvent.click(within(appsSheet).getByText('Apps'));

    // Reorder Beta earlier than Alpha using action sheet
    const pinnedMenu = within(appsSheet).getByRole('menu', { name: 'Pinned apps' });
    expect(within(pinnedMenu).getByTestId('pin-drag-handle-plugin-beta')).toBeTruthy();

    fireEvent.click(
      within(appsSheet).getAllByRole('button', { name: 'More actions for Alpha' })[0]!,
    );
    const actionSheet = screen.getByTestId('studio-action-sheet');
    fireEvent.click(within(actionSheet).getByRole('menuitem', { name: 'Move later' }));
    expect(onReorderPinned).toHaveBeenCalledWith(['plugin-beta', 'plugin-alpha']);
  });
});
