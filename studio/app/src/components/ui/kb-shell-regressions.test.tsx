/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { KBSidebar, shouldAutoCollapsePanel, type NavigationItem } from './kb-sidebar';
import { KBMobileChrome, KBMobileShell } from './kb-mobile-shell';
import { KBPageLayout } from './kb-page-layout';

const HERE = dirname(fileURLToPath(import.meta.url));

const BASE_ITEMS: NavigationItem[] = [
  {
    key: 'home',
    label: 'Home',
    children: [
      { key: 'dashboard', label: 'Dashboard', path: '/' },
      { key: 'projects', label: 'Projects', path: '/projects' },
      { key: 'activity', label: 'Activity', path: '/p/activity' },
    ],
  },
  {
    key: 'observability',
    label: 'Observability',
    children: [
      { key: 'metrics', label: 'Metrics', path: '/observability/prometheus-metrics' },
      { key: 'logs', label: 'Logs', path: '/observability/logs' },
    ],
  },
  {
    key: 'plugins',
    label: 'Marketplace',
    path: '/marketplace',
  },
  {
    key: 'admin',
    label: 'Administration',
    path: '/admin',
  },
  {
    key: 'apps',
    label: 'Apps',
    attentionLabel: '1 plugin needs attention',
    children: [
      { key: 'plugin-demo', label: 'Demo', path: '/p/demo' },
    ],
  },
];

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('Studio shell regressions', () => {
  it('layers tablet overlay panel strictly above overlay backdrop in CSS', () => {
    const css = readFileSync(resolve(HERE, 'kb-sidebar.module.css'), 'utf8');
    expect(css).toMatch(/\.overlayBackdrop\s*\{[^}]*z-index:\s*calc\(var\(--z-overlay\)\s*-\s*1\)/);
    expect(css).toMatch(/\.overlayPanel\s*\{[^}]*z-index:\s*var\(--z-overlay\)/);
  });

  it('auto-closes overlay panel when currentPath changes', () => {
    const onCollapse = vi.fn();
    const { rerender } = render(
      <KBSidebar
        items={BASE_ITEMS}
        currentPath="/"
        overlayPanel
        collapsed={false}
        onCollapse={onCollapse}
        onNavigate={vi.fn()}
      />,
    );

    expect(screen.getByTestId('studio-tablet-overlay-panel')).toBeDefined();
    rerender(
      <KBSidebar
        items={BASE_ITEMS}
        currentPath="/projects"
        overlayPanel
        collapsed={false}
        onCollapse={onCollapse}
        onNavigate={vi.fn()}
      />,
    );

    expect(onCollapse).toHaveBeenCalledWith(true);
  });

  it('navigates to / Dashboard when clicking Home rail button from a Home sub-route', () => {
    const onNavigate = vi.fn();
    render(
      <KBSidebar
        items={BASE_ITEMS}
        currentPath="/projects"
        onNavigate={onNavigate}
      />,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'Home' }));
    expect(onNavigate).toHaveBeenCalledWith('/');
  });

  it('exposes Observability, Marketplace, and Administration in mobile Menu sheet and omits Keyboard shortcuts', () => {
    const onNavigate = vi.fn();
    render(
      <KBMobileChrome
        sidebarProps={{
          items: BASE_ITEMS,
          currentPath: '/',
          onNavigate,
          profileMenuItems: [
            { key: 'settings', label: 'Settings', onClick: vi.fn() },
            { key: 'shortcuts', label: 'Keyboard shortcuts', onClick: vi.fn() },
            { key: 'logout', label: 'Sign out', danger: true, onClick: vi.fn() },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const drawer = screen.getByTestId('studio-menu-drawer');
    expect(drawer.textContent).toContain('Observability');
    expect(drawer.textContent).toContain('Marketplace');
    expect(drawer.textContent).toContain('Administration');
    expect(drawer.textContent).not.toContain('Keyboard shortcuts');

    fireEvent.click(screen.getByRole('menuitem', { name: 'Observability' }));
    expect(onNavigate).toHaveBeenCalledWith('/observability/prometheus-metrics');
  });

  it('renders exactly one shell <main> landmark in KBMobileShell and KBPageLayout', () => {
    const { container: mobileContainer } = render(
      <KBMobileShell sidebarProps={{ items: BASE_ITEMS, currentPath: '/' }}>
        <div>Page content</div>
      </KBMobileShell>,
    );
    expect(mobileContainer.querySelectorAll('main')).toHaveLength(1);
    expect(mobileContainer.querySelector('main')?.textContent).toContain('Page content');

    cleanup();

    const { container: layoutContainer } = render(
      <KBPageLayout
        breadcrumbTitle="Not Found"
        sidebarProps={{ items: BASE_ITEMS, currentPath: '/missing' }}
      >
        <div>404 body</div>
      </KBPageLayout>,
    );
    expect(layoutContainer.querySelectorAll('main')).toHaveLength(1);
    expect(layoutContainer.querySelector('main')?.textContent).toContain('404 body');
    expect(screen.getByTestId('studio-workspace-bar').textContent).toContain('Not Found');
  });

  it('hides the mobile project switcher pill on /admin/* routes and keeps it on project routes', () => {
    const mobileProjectSelector = vi.fn(() => <span data-testid="mobile-project-pill">qa-fixture</span>);
    const { rerender } = render(
      <MemoryRouter>
        <KBMobileChrome
          sidebarProps={{
            items: BASE_ITEMS,
            currentPath: '/admin/platform/connections',
            onNavigate: vi.fn(),
            mobileProjectSelector,
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('mobile-project-pill')).toBeNull();

    rerender(
      <MemoryRouter>
        <KBMobileChrome
          sidebarProps={{
            items: BASE_ITEMS,
            currentPath: '/p/workflows/triggers',
            onNavigate: vi.fn(),
            mobileProjectSelector,
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('mobile-project-pill')).toBeTruthy();
  });

  it('resolves first federated plugin item for the mobile dock slot and falls back to Observability', () => {
    const onNavigate = vi.fn();
    const withoutPlugins: NavigationItem[] = BASE_ITEMS.map((item) =>
      item.key === 'apps'
        ? { ...item, children: [] }
        : item,
    );

    const { rerender } = render(
      <KBMobileChrome
        sidebarProps={{
          items: BASE_ITEMS,
          currentPath: '/p/demo',
          contextKey: 'plugin-demo',
          onNavigate,
        }}
      />,
    );

    const pluginTab = screen.getByRole('button', { name: 'Demo' });
    expect(pluginTab.getAttribute('aria-current')).toBe('page');
    fireEvent.click(pluginTab);
    expect(onNavigate).toHaveBeenCalledWith('/p/demo');
    onNavigate.mockClear();

    rerender(
      <KBMobileChrome
        sidebarProps={{
          items: BASE_ITEMS,
          currentPath: '/',
          onNavigate,
        }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Demo' }));
    expect(onNavigate).toHaveBeenCalledWith('/p/demo');

    rerender(
      <KBMobileChrome
        sidebarProps={{
          items: withoutPlugins,
          currentPath: '/',
          onNavigate,
        }}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Demo' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Observability' })).toBeTruthy();
  });

  it('shows rail tooltip on keyboard focus and suppresses it on mouse click until blur or hover', async () => {
    render(
      <KBSidebar
        items={BASE_ITEMS}
        currentPath="/"
        onNavigate={vi.fn()}
      />,
    );

    const appsButton = screen.getByRole('menuitem', { name: 'Apps' });

    // Keyboard Tab focus (without mousedown) opens the tooltip.
    fireEvent.focus(appsButton);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('Apps — 1 plugin needs attention');

    // Pointer click suppresses the tooltip even while the button stays focused and pointer leaves.
    fireEvent.mouseDown(appsButton);
    fireEvent.click(appsButton);
    fireEvent.mouseLeave(appsButton);
    await waitFor(() => {
      const currentTooltip = screen.queryByRole('tooltip');
      expect(
        !currentTooltip || currentTooltip.closest('.ant-tooltip')?.classList.contains('ant-tooltip-hidden'),
      ).toBe(true);
    });

    // Blur clears suppression so a subsequent keyboard focus shows the tooltip again.
    fireEvent.blur(appsButton);
    fireEvent.focus(appsButton);
    await waitFor(() => {
      const reopened = screen.getByRole('tooltip');
      expect(reopened.textContent).toContain('Apps — 1 plugin needs attention');
      expect(reopened.closest('.ant-tooltip')?.classList.contains('ant-tooltip-hidden')).toBe(false);
    });
  });

  it('renders fixed TopBar sidebar toggle and keeps Help in permanent rail when collapsed', () => {
    render(
      <KBPageLayout
        sidebarProps={{ items: BASE_ITEMS, currentPath: '/', onNavigate: vi.fn() }}
      >
        <div>Workspace</div>
      </KBPageLayout>,
    );

    const toggle = screen.getByTestId('studio-sidebar-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: 'Help' })).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.getByTestId('studio-sidebar-toggle').getAttribute('aria-expanded')).toBe('false');
    // Help stays accessible in the permanent rail even with the panel collapsed.
    expect(screen.getByRole('button', { name: 'Help' })).toBeTruthy();

    fireEvent.click(screen.getByTestId('studio-sidebar-toggle'));
    expect(screen.getByTestId('studio-sidebar-toggle').getAttribute('aria-expanded')).toBe('true');
  });

  it('auto-collapses and hides TopBar toggle for pinned 1-page plugins without a context panel', () => {
    const pinnedCommit: NavigationItem = {
      key: 'plugin-commit',
      label: 'Commit',
      path: '/p/commit',
      pinned: true,
    };
    const itemsWithPinned = [...BASE_ITEMS, pinnedCommit];

    expect(shouldAutoCollapsePanel({
      items: itemsWithPinned,
      currentPath: '/p/commit',
      contextKey: 'plugin-commit',
      hasContextPanel: false,
    })).toBe(true);

    expect(shouldAutoCollapsePanel({
      items: itemsWithPinned,
      currentPath: '/p/commit',
      contextKey: 'plugin-commit',
      hasContextPanel: true,
    })).toBe(false);

    render(
      <KBPageLayout
        sidebarProps={{
          items: itemsWithPinned,
          currentPath: '/p/commit',
          contextKey: 'plugin-commit',
          hasContextPanel: false,
          onNavigate: vi.fn(),
        }}
      >
        <div>Commit body</div>
      </KBPageLayout>,
    );

    expect(screen.queryByTestId('studio-sidebar-toggle')).toBeNull();
    expect(screen.getByRole('button', { name: 'Help' })).toBeTruthy();
  });

  it('toggles the panel when repeat-clicking the active rail icon', () => {
    const onCollapse = vi.fn();
    render(
      <KBSidebar
        items={BASE_ITEMS}
        currentPath="/observability/logs"
        collapsed={false}
        onCollapse={onCollapse}
        onNavigate={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'Observability' }));
    expect(onCollapse).toHaveBeenCalledWith(true);
  });
});
