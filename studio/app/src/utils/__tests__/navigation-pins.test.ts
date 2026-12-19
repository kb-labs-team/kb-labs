import { describe, expect, it } from 'vitest';
import { splitPinnedNavigation } from '../navigation-pins';
import { buildAppsNavigation, type AppNavigationEntry } from '../build-apps-navigation';
import { EMPTY_NAVIGATION_PREFERENCES } from '../navigation-settings-migration';
import type { NavigationItem } from '@/components/ui';

const items: NavigationItem[] = [
  { key: 'plugin-alpha', label: 'Alpha', path: '/p/alpha' },
  {
    key: 'plugin-beta',
    label: 'Beta',
    collapsible: true,
    children: [
      { key: 'beta-main', label: 'Main', path: '/p/beta' },
      { key: 'beta-history', label: 'History', path: '/p/beta/history' },
    ],
  },
];

const entries: AppNavigationEntry[] = [
  { item: items[0]!, section: 'delivery' },
  { item: items[1]!, section: 'work' },
];

describe('personal navigation pins', () => {
  // case: S-362.10
  it('moves available items to the rail in saved order and retains their destinations', () => {
    const result = splitPinnedNavigation(items, ['plugin-beta', 'missing', 'plugin-alpha', 'plugin-beta']);
    expect(result.pinned.map(item => item.key)).toEqual(['plugin-beta', 'plugin-alpha']);
    expect(result.pinned[0]?.children).toEqual(items[1]?.children);
    expect(result.remaining).toEqual([]);
  });

  // case: S-362.10
  it('excludes pinned items from sections and restores them on unpin', () => {
    const prefs = {
      ...EMPTY_NAVIGATION_PREFERENCES,
      customSections: [{ id: 'tools', label: 'Tools' }],
      placement: { 'plugin-alpha': 'tools', 'plugin-beta': 'tools' },
    };
    const pinned = splitPinnedNavigation(items, ['plugin-alpha']);
    const remainingEntries = entries.filter(e => pinned.remaining.some(r => r.key === e.item.key));
    const grouped = buildAppsNavigation(remainingEntries, prefs);
    expect(grouped[0]?.children?.map(item => item.key)).toEqual(['plugin-beta']);

    const unpinned = splitPinnedNavigation(items, []);
    const unpinnedEntries = entries.filter(e => unpinned.remaining.some(r => r.key === e.item.key));
    expect(buildAppsNavigation(unpinnedEntries, prefs)[0]?.children?.map(item => item.key))
      .toEqual(['plugin-alpha', 'plugin-beta']);
  });

  // case: S-362.10
  it('lists each item once even if duplicate entries are passed', () => {
    expect(
      buildAppsNavigation([...entries, entries[0]!], EMPTY_NAVIGATION_PREFERENCES)
        .flatMap(section => section.children ?? [])
        .map(item => item.key),
    ).toEqual(['plugin-beta', 'plugin-alpha']);
  });
});
