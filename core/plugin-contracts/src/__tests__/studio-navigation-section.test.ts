import { describe, expect, it } from 'vitest';
import {
  STUDIO_NAVIGATION_SECTIONS,
  normalizeStudioNavigationSection,
  validateManifest,
  type ManifestV3,
} from '../index.js';

describe('STUDIO_NAVIGATION_SECTIONS', () => {
  it('defines the closed built-in section list in fixed order', () => {
    expect(STUDIO_NAVIGATION_SECTIONS.map((s) => s.id)).toEqual([
      'work',
      'delivery',
      'insights',
      'knowledge',
      'integrations',
      'other',
    ]);
  });

  it('normalizes valid values and falls back to other for missing or unknown values', () => {
    for (const section of STUDIO_NAVIGATION_SECTIONS) {
      expect(normalizeStudioNavigationSection(section.id)).toBe(section.id);
    }
    expect(normalizeStudioNavigationSection(undefined)).toBe('other');
    expect(normalizeStudioNavigationSection(null)).toBe('other');
    expect(normalizeStudioNavigationSection('')).toBe('other');
    expect(normalizeStudioNavigationSection('custom')).toBe('other');
    expect(normalizeStudioNavigationSection('Delivery')).toBe('other');
    expect(normalizeStudioNavigationSection(42)).toBe('other');
  });

  it('validates studio.navigation.section in validateManifest', () => {
    const base: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/test-nav',
      version: '1.0.0',
      studio: {
        version: 2,
        remoteName: 'testNav',
        pages: [],
        navigation: { section: 'delivery' },
      },
    };
    expect(validateManifest(base).valid).toBe(true);

    const invalid: ManifestV3 = {
      ...base,
      studio: {
        ...base.studio!,
        navigation: { section: 'unknown' as 'other' },
      },
    };
    const result = validateManifest(invalid);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('studio.navigation.section'))).toBe(true);
  });
});
