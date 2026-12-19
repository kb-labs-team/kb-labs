import { describe, expect, it } from 'vitest';
import { migrateNavigationSettings } from '../navigation-settings-migration';

describe('migrateNavigationSettings', () => {
  // case: S-362.10
  it('migrates legacy categories into customSections, placement, and sectionOrder', () => {
    const migrated = migrateNavigationSettings({
      pinnedKeys: ['plugin-alpha', 'plugin-alpha'],
      categories: [
        { id: 'cat-2', label: 'Second', order: 2, itemKeys: ['plugin-beta', 'plugin-gamma'] },
        { id: 'cat-1', label: 'First', order: 1, itemKeys: ['plugin-beta'] },
      ],
    });
    expect(migrated.pinnedKeys).toEqual(['plugin-alpha']);
    expect(migrated.customSections).toEqual([
      { id: 'cat-1', label: 'First' },
      { id: 'cat-2', label: 'Second' },
    ]);
    // First category by order wins on duplicate assignment
    expect(migrated.placement).toEqual({
      'plugin-beta': 'cat-1',
      'plugin-gamma': 'cat-2',
    });
    expect(migrated.sectionOrder).toEqual([
      'work',
      'delivery',
      'insights',
      'knowledge',
      'integrations',
      'other',
      'cat-1',
      'cat-2',
    ]);
    expect(migrated.hidden).toEqual([]);
    expect(migrated.expanded).toEqual([]);
    expect('categories' in migrated).toBe(false);
  });

  // case: S-362.12
  it('preserves diff-based preferences and ignores malformed fields', () => {
    const migrated = migrateNavigationSettings({
      pinnedKeys: ['plugin-a', 123],
      customSections: [{ id: 'custom-1', label: 'Team' }, { id: '', label: 'Skip' }],
      sectionOrder: ['custom-1', 'delivery'],
      placement: { 'plugin-a': 'custom-1', bad: 42 },
      hidden: ['plugin-hidden'],
      expanded: ['plugin-analytics'],
    });
    expect(migrated).toEqual({
      pinnedKeys: ['plugin-a'],
      customSections: [{ id: 'custom-1', label: 'Team' }],
      sectionOrder: ['custom-1', 'delivery'],
      placement: { 'plugin-a': 'custom-1' },
      hidden: ['plugin-hidden'],
      expanded: ['plugin-analytics'],
    });
  });

  // case: S-362.11
  it('returns empty defaults for null or non-object input', () => {
    expect(migrateNavigationSettings(null)).toEqual({
      pinnedKeys: [],
      customSections: [],
      sectionOrder: [],
      placement: {},
      hidden: [],
      expanded: [],
    });
  });
});
