import { describe, expect, it } from 'vitest';
import { mergeVisibleCategoryKeys } from '../components/category-keys';

describe('category selection', () => {
  // case: S-362.9
  it('keeps saved keys outside the currently available Apps when editing a category', () => {
    expect(mergeVisibleCategoryKeys(['missing', 'app-a', 'shell'], ['app-b'], new Set(['app-a', 'app-b'])))
      .toEqual(['missing', 'shell', 'app-b']);
  });

  // case: S-362.9
  it('allows clearing visible selections while retaining unavailable items', () => {
    expect(mergeVisibleCategoryKeys(['app-a', 'unavailable'], [], new Set(['app-a'])))
      .toEqual(['unavailable']);
  });
});
