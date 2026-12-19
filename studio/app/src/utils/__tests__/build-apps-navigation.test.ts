import { describe, expect, it } from 'vitest';
import { buildAppsNavigation, getOrderedSections, type AppNavigationEntry } from '../build-apps-navigation';
import { EMPTY_NAVIGATION_PREFERENCES } from '../navigation-settings-migration';

const makeEntry = (key: string, label: string, section: AppNavigationEntry['section']): AppNavigationEntry => ({
  item: { key, label, path: `/p/${key}` },
  section,
});

describe('buildAppsNavigation', () => {
  // case: S-362.11
  it('groups Apps in fixed section order, alphabetically inside each section, and omits empty sections', () => {
    const entries: AppNavigationEntry[] = [
      makeEntry('plugin-release', 'Release', 'delivery'),
      makeEntry('plugin-commit', 'Commit', 'delivery'),
      makeEntry('plugin-docs', 'Docs & architecture', 'knowledge'),
      makeEntry('plugin-agent', 'Agent', 'work'),
      makeEntry('plugin-misc', 'Misc', 'other'),
      makeEntry('plugin-qa', 'QA', 'delivery'),
    ];
    const sections = buildAppsNavigation(entries, EMPTY_NAVIGATION_PREFERENCES);
    expect(sections.map((s) => s.label)).toEqual(['Work', 'Delivery', 'Knowledge', 'Other']);
    expect(sections.find((s) => s.key === 'section-delivery')?.children?.map((c) => c.label)).toEqual([
      'Commit',
      'QA',
      'Release',
    ]);
  });

  // case: S-362.11
  it('routes unknown declared sections to Other', () => {
    const entries: AppNavigationEntry[] = [
      makeEntry('plugin-unknown', 'Unknown', 'not-a-section' as 'other'),
    ];
    const sections = buildAppsNavigation(entries, EMPTY_NAVIGATION_PREFERENCES);
    expect(sections.map((s) => s.key)).toEqual(['section-other']);
    expect(sections[0]?.children?.map((c) => c.key)).toEqual(['plugin-unknown']);
  });

  // case: S-362.12
  it('applies placement overrides, ignores stale placements, and supports custom sections', () => {
    const entries: AppNavigationEntry[] = [
      makeEntry('plugin-commit', 'Commit', 'delivery'),
      makeEntry('plugin-qa', 'QA', 'delivery'),
      makeEntry('plugin-agent', 'Agent', 'work'),
    ];
    const prefs = {
      ...EMPTY_NAVIGATION_PREFERENCES,
      customSections: [{ id: 'favorites', label: 'Favorites' }],
      placement: {
        'plugin-commit': 'favorites',
        'plugin-qa': 'deleted-section',
      },
    };
    const sections = buildAppsNavigation(entries, prefs);
    expect(sections.find((s) => s.key === 'section-favorites')?.children?.map((c) => c.key)).toEqual([
      'plugin-commit',
    ]);
    expect(sections.find((s) => s.key === 'section-delivery')?.children?.map((c) => c.key)).toEqual([
      'plugin-qa',
    ]);
  });

  // case: S-362.12
  it('hides hidden Apps and respects custom section order while placing new Apps in their declared section', () => {
    const entries: AppNavigationEntry[] = [
      makeEntry('plugin-agent', 'Agent', 'work'),
      makeEntry('plugin-commit', 'Commit', 'delivery'),
      makeEntry('plugin-new', 'Analytics', 'insights'),
    ];
    const prefs = {
      ...EMPTY_NAVIGATION_PREFERENCES,
      sectionOrder: ['insights', 'delivery', 'work'],
      hidden: ['plugin-commit'],
    };
    const sections = buildAppsNavigation(entries, prefs);
    expect(sections.map((s) => s.key)).toEqual(['section-insights', 'section-work']);
    expect(sections[0]?.children?.map((c) => c.key)).toEqual(['plugin-new']);
  });

  // case: S-362.12
  it('falls back to Untitled section when a custom section label is blank', () => {
    const ordered = getOrderedSections({
      customSections: [{ id: 'custom-1', label: '   ' }],
      sectionOrder: ['custom-1'],
    });
    expect(ordered[0]).toEqual({ id: 'custom-1', label: 'Untitled section', builtin: false });
  });
});
