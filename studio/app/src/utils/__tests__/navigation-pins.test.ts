import { describe, expect, it } from 'vitest';
import { splitPinnedNavigation } from '../navigation-pins';
import { applyNavigationCategories } from '../apply-navigation-categories';
import type { NavigationItem } from '@/components/ui';

const items: NavigationItem[] = [
  { key: 'plugin-alpha', label: 'Alpha', path: '/p/alpha' },
  { key: 'plugin-beta', label: 'Beta', children: [
    { key: 'beta-main', label: 'Main', path: '/p/beta' },
    { key: 'beta-history', label: 'History', path: '/p/beta/history' },
  ] },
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
  it('excludes pinned items from categories and restores them on unpin', () => {
    const categories = [{ id: 'tools', label: 'Tools', order: 0, itemKeys: ['plugin-alpha', 'plugin-beta'] }];
    const pinned = splitPinnedNavigation(items, ['plugin-alpha']);
    const grouped = applyNavigationCategories(pinned.remaining, categories);
    expect(grouped[0]?.children?.map(item => item.key)).toEqual(['plugin-beta']);
    const unpinned = splitPinnedNavigation(items, []);
    expect(applyNavigationCategories(unpinned.remaining, categories)[0]?.children?.map(item => item.key))
      .toEqual(['plugin-alpha', 'plugin-beta']);
  });

  // case: S-362.10
  it('lists an item once when imported categories contain duplicate assignments', () => {
    const categories = [
      { id: 'one', label: 'One', order: 0, itemKeys: ['plugin-alpha', 'plugin-alpha'] },
      { id: 'two', label: 'Two', order: 1, itemKeys: ['plugin-alpha', 'plugin-beta'] },
    ];
    expect(applyNavigationCategories(items, categories).flatMap(item => item.children ?? []).map(item => item.key))
      .toEqual(['plugin-alpha', 'plugin-beta']);
  });
});
