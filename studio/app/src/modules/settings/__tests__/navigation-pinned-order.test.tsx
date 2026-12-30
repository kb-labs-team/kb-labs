/** @vitest-environment jsdom */
import { describe, expect, it, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { NavigationSettings } from '../components/navigation-settings';
import { NavigationItemsProvider, type NavigationItemDescriptor } from '@/providers/navigation-items-provider';
import { SettingsProvider } from '@/providers/settings-provider';

const apps: NavigationItemDescriptor[] = [
  { key: 'plugin-agent', label: 'Agent', section: 'work' },
  { key: 'plugin-ops', label: 'Ops', section: 'work' },
  { key: 'plugin-workflows', label: 'Workflows', section: 'work' },
  { key: 'plugin-commit', label: 'Commit', section: 'delivery' },
];

function seedPinned(pinnedKeys: string[]) {
  localStorage.setItem(
    'kb-studio-settings',
    JSON.stringify({
      navigation: {
        pinnedKeys,
        customSections: [],
        sectionOrder: [],
        placement: {},
        hidden: [],
        expanded: [],
      },
    }),
  );
}

function renderSettings() {
  return render(
    <MemoryRouter>
      <SettingsProvider>
        <NavigationItemsProvider items={apps}>
          <NavigationSettings />
        </NavigationItemsProvider>
      </SettingsProvider>
    </MemoryRouter>,
  );
}

function readSavedPinnedKeys(): string[] {
  const saved = JSON.parse(localStorage.getItem('kb-studio-settings') ?? '{}');
  return saved.navigation?.pinnedKeys ?? [];
}

describe('NavigationSettings pinned apps reordering', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  // case: S-395.9
  it('hides the pinned order section when no apps are pinned', () => {
    renderSettings();
    expect(screen.queryByRole('heading', { name: 'Pinned on rail' })).toBeNull();
  });

  // case: S-395.9
  it('reorders pinned apps with Move up and Move down buttons and respects boundaries', () => {
    seedPinned(['plugin-agent', 'plugin-ops', 'plugin-workflows']);
    renderSettings();

    const section = screen.getByRole('heading', { name: 'Pinned on rail' }).closest('section');
    expect(section).not.toBeNull();
    const withinPinned = within(section as HTMLElement);

    expect((withinPinned.getByRole('button', { name: 'Move pinned Agent up' }) as HTMLButtonElement).disabled).toBe(true);
    expect((withinPinned.getByRole('button', { name: 'Move pinned Workflows down' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(withinPinned.getByRole('button', { name: 'Move pinned Workflows up' }));
    expect(readSavedPinnedKeys()).toEqual(['plugin-agent', 'plugin-workflows', 'plugin-ops']);

    fireEvent.click(withinPinned.getByRole('button', { name: 'Move pinned Agent down' }));
    expect(readSavedPinnedKeys()).toEqual(['plugin-workflows', 'plugin-agent', 'plugin-ops']);
  });

  // case: S-395.9
  it('reorders pinned apps via drag-and-drop and unpins while preserving remaining order', () => {
    seedPinned(['plugin-agent', 'plugin-ops', 'plugin-workflows', 'plugin-missing']);
    renderSettings();

    const rows = screen.getAllByTestId('pinned-nav-row');
    expect(rows).toHaveLength(3);

    const dataTransfer = {
      effectAllowed: 'move',
      dropEffect: 'move',
      setData: () => {},
      getData: () => 'plugin-workflows',
    };

    fireEvent.dragStart(rows[2]!, { dataTransfer });
    fireEvent.dragOver(rows[0]!, { dataTransfer });
    fireEvent.drop(rows[0]!, { dataTransfer });
    fireEvent.dragEnd(rows[2]!);

    expect(readSavedPinnedKeys()).toEqual(['plugin-workflows', 'plugin-agent', 'plugin-ops', 'plugin-missing']);

    fireEvent.click(screen.getByRole('button', { name: 'Unpin Agent' }));
    expect(readSavedPinnedKeys()).toEqual(['plugin-workflows', 'plugin-ops', 'plugin-missing']);
  });
});
