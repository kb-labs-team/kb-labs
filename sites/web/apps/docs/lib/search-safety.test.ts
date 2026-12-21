import { describe, it, expect } from 'vitest';
import { parseSearchLocale, isSafeRelativeSlug, splitHighlightedSegments } from './search-safety';

describe('S-380.5 — docs search locale validation and safe highlighting', () => {
  // case: S-380.5
  it('allows only allowlisted locales and rejects traversal attempts', () => {
    expect(parseSearchLocale(null)).toBe('en');
    expect(parseSearchLocale('en')).toBe('en');
    expect(parseSearchLocale('ru')).toBe('ru');
    expect(parseSearchLocale('../../etc')).toBeNull();
    expect(parseSearchLocale('en/../../etc')).toBeNull();
    expect(parseSearchLocale('fr')).toBeNull();
    expect(parseSearchLocale('')).toBeNull();
  });

  // case: S-380.5
  it('splits highlighted match segments without HTML strings', () => {
    expect(splitHighlightedSegments('<img src=x onerror=alert(1)> guide', 'guide')).toEqual([
      { text: '<img src=x onerror=alert(1)> ', match: false },
      { text: 'guide', match: true },
    ]);
    expect(splitHighlightedSegments('Alpha beta alpha', 'alpha')).toEqual([
      { text: 'Alpha', match: true },
      { text: ' beta ', match: false },
      { text: 'alpha', match: true },
    ]);
    expect(splitHighlightedSegments('Hello', '')).toEqual([{ text: 'Hello', match: false }]);
  });

  // case: S-380.5
  it('accepts only safe same-origin relative slugs', () => {
    expect(isSafeRelativeSlug('/en/guides/testing')).toBe(true);
    expect(isSafeRelativeSlug('//evil.example/phish')).toBe(false);
    expect(isSafeRelativeSlug('/\\evil.example/phish')).toBe(false);
    expect(isSafeRelativeSlug('/en/guides/foo bar')).toBe(false);
    expect(isSafeRelativeSlug('/en/guides/foo\tbar')).toBe(false);
    expect(isSafeRelativeSlug('/en/guides/foo\nbar')).toBe(false);
    expect(isSafeRelativeSlug('/en/guides/foo\u0000bar')).toBe(false);
    expect(isSafeRelativeSlug('/en/guides/foo\u007fbar')).toBe(false);
    expect(isSafeRelativeSlug('javascript:alert(1)')).toBe(false);
    expect(isSafeRelativeSlug('https://evil.example')).toBe(false);
  });
});
