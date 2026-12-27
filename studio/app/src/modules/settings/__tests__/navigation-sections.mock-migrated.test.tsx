/** @vitest-environment jsdom */
/**
 * Migrated from e2e/studio/fixture-cases/navigation-sections.spec.ts.
 * Covers @S-362.11 and @S-362.12 against real KBSidebar, buildAppsNavigation,
 * and NavigationSettings components without browser route mocking.
 */
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { KBSidebar, type NavigationItem } from '@/components/ui/kb-sidebar';
import { NavigationSettings } from '@/modules/settings/components/navigation-settings';
import { NavigationItemsProvider, type NavigationItemDescriptor } from '@/providers/navigation-items-provider';
import { SettingsProvider } from '@/providers/settings-provider';
import { buildAppsNavigation, type AppNavigationEntry } from '@/utils/build-apps-navigation';
import { EMPTY_NAVIGATION_PREFERENCES } from '@/utils/navigation-settings-migration';

const MOCK_ENTRIES: AppNavigationEntry[] = [
  {
    section: 'work',
    item: { key: 'plugin-agents', label: 'Agent', path: '/p/agent' },
  },
  {
    section: 'insights',
    item: {
      key: 'plugin-analytics',
      label: 'Analytics',
      collapsible: true,
      children: [
        { key: 'analytics.overview', label: 'Overview', path: '/p/analytics/overview' },
        { key: 'analytics.events', label: 'Events', path: '/p/analytics/events' },
        { key: 'analytics.llm', label: 'AI spend', path: '/p/analytics/llm' },
      ],
    },
  },
  {
    section: 'delivery',
    item: { key: 'plugin-commit', label: 'Commit', path: '/p/commit' },
  },
  {
    section: 'delivery',
    item: { key: 'plugin-qa', label: 'QA', path: '/p/qa' },
  },
  {
    section: 'delivery',
    item: { key: 'plugin-quality', label: 'Quality', path: '/p/quality' },
  },
  {
    section: 'delivery',
    item: { key: 'plugin-release', label: 'Release', path: '/p/release' },
  },
  {
    section: 'knowledge',
    item: { key: 'plugin-viewer', label: 'Docs & architecture', path: '/p/viewer' },
  },
  {
    section: 'integrations',
    item: { key: 'plugin-github', label: 'GitHub', path: '/p/github' },
  },
  {
    section: 'other',
    item: { key: 'plugin-sandbox', label: 'Sandbox', path: '/p/sandbox' },
  },
];

const DESCRIPTORS: NavigationItemDescriptor[] = [
  { key: 'plugin-agents', label: 'Agent', section: 'work' },
  { key: 'plugin-analytics', label: 'Analytics', section: 'insights' },
  { key: 'plugin-commit', label: 'Commit', section: 'delivery' },
  { key: 'plugin-qa', label: 'QA', section: 'delivery' },
  { key: 'plugin-quality', label: 'Quality', section: 'delivery' },
  { key: 'plugin-release', label: 'Release', section: 'delivery' },
  { key: 'plugin-viewer', label: 'Docs & architecture', section: 'knowledge' },
  { key: 'plugin-github', label: 'GitHub', section: 'integrations' },
  { key: 'plugin-sandbox', label: 'Sandbox', section: 'other' },
];

function makeSidebarItems(entries: AppNavigationEntry[], prefs = EMPTY_NAVIGATION_PREFERENCES): NavigationItem[] {
  return [
    {
      key: 'home',
      label: 'Home',
      children: [{ key: 'dashboard', label: 'Dashboard', path: '/' }],
    },
    {
      key: 'apps',
      label: 'Apps',
      children: buildAppsNavigation(entries, prefs),
    },
  ];
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('navigation-sections (migrated from fixture-cases/navigation-sections.spec.ts)', () => {
  // case: S-362.11
  it('groups Apps into built-in sections, toggles collapsible Analytics, and filters (>8 Apps) with Escape clear', () => {
    const items = makeSidebarItems(MOCK_ENTRIES);

    function SidebarHarness() {
      const [expandedKeys, setExpandedKeys] = React.useState<string[]>([]);
      return (
        <KBSidebar
          items={items}
          currentPath="/"
          contextKey="apps"
          expandedKeys={expandedKeys}
          onExpandedChange={setExpandedKeys}
          onNavigate={vi.fn()}
          panelFooter={<button type="button">Manage apps</button>}
        />
      );
    }

    const { rerender } = render(<SidebarHarness />);
    const panel = screen.getByRole('region', { name: 'Apps' });

    for (const label of ['Work', 'Delivery', 'Insights', 'Knowledge', 'Integrations', 'Other']) {
      expect(within(panel).getByText(label)).toBeTruthy();
    }
    expect(within(panel).getByRole('button', { name: 'Manage apps' })).toBeTruthy();

    // Multi-page Analytics starts collapsed and expands on click.
    const analyticsToggle = within(panel).getByRole('menuitem', { name: 'Analytics' });
    expect(analyticsToggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(analyticsToggle);
    expect(analyticsToggle.getAttribute('aria-expanded')).toBe('true');
    expect(within(panel).getByRole('menuitem', { name: 'AI spend' })).toBeTruthy();

    // Automatic filter (>8 Apps): matches child labels, shows empty state, clears on Escape.
    const filter = within(panel).getByRole('textbox', { name: 'Filter apps' });
    fireEvent.change(filter, { target: { value: 'spend' } });
    expect(within(panel).getByRole('menuitem', { name: 'AI spend' })).toBeTruthy();
    expect(within(panel).queryByRole('menuitem', { name: 'Commit' })).toBeNull();

    fireEvent.change(filter, { target: { value: 'zzz-no-match' } });
    expect(within(panel).getByText('No matching apps')).toBeTruthy();

    fireEvent.keyDown(filter, { key: 'Escape' });
    expect(within(panel).getByRole('menuitem', { name: 'Commit' })).toBeTruthy();

    // Expanded state survives re-render when passed back from persisted settings.
    rerender(
      <KBSidebar
        items={items}
        currentPath="/"
        contextKey="apps"
        expandedKeys={['plugin-analytics']}
        onExpandedChange={vi.fn()}
        onNavigate={vi.fn()}
      />,
    );
    expect(within(screen.getByRole('region', { name: 'Apps' })).getByRole('menuitem', { name: 'Analytics' }).getAttribute('aria-expanded')).toBe('true');
  });

  // case: S-362.12
  it('hides an App, creates and names a personal section, reorders built-in sections, persists across remount, and resets', () => {
    const renderSettings = () =>
      render(
        <MemoryRouter>
          <SettingsProvider>
            <NavigationItemsProvider items={DESCRIPTORS}>
              <NavigationSettings />
            </NavigationItemsProvider>
          </SettingsProvider>
        </MemoryRouter>,
      );

    const view = renderSettings();

    // Hide GitHub
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide GitHub' }));

    // Add personal section and name it Favorites
    fireEvent.click(screen.getByRole('button', { name: 'Add section' }));
    const sectionInput = screen.getByRole('textbox', { name: 'Section name' });
    fireEvent.change(sectionInput, { target: { value: 'Favorites' } });

    // Move Delivery up
    fireEvent.click(screen.getByRole('button', { name: 'Move Delivery up' }));

    // Verify persistence across unmount / remount (localStorage reload)
    const raw = window.localStorage.getItem('kb-studio-settings');
    expect(raw).toBeTruthy();
    const saved = JSON.parse(raw!) as {
      navigation: {
        hidden: string[];
        customSections: Array<{ id: string; label: string }>;
        sectionOrder: string[];
      };
    };
    expect(saved.navigation.hidden).toContain('plugin-github');
    expect(saved.navigation.customSections.some((section) => section.label === 'Favorites')).toBe(true);
    expect(saved.navigation.sectionOrder[0]).toBe('delivery');

    view.unmount();
    renderSettings();

    expect((screen.getByRole('checkbox', { name: 'Hide GitHub' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('textbox', { name: 'Section name' }) as HTMLInputElement).value).toBe('Favorites');

    // Reset navigation via confirmation modal
    fireEvent.click(screen.getByRole('button', { name: 'Reset navigation' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset' }));

    expect((screen.getByRole('checkbox', { name: 'Hide GitHub' }) as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole('textbox', { name: 'Section name' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset navigation' })).toBeNull();
  });
});
