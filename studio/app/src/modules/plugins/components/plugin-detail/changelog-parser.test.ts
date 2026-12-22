import { describe, expect, it } from 'vitest';
import { parseChangelogSections } from './changelog-parser';

describe('parseChangelogSections', () => {
  it('returns empty array for empty or title-only markdown', () => {
    expect(parseChangelogSections('')).toEqual([]);
    expect(parseChangelogSections('# Changelog\n\n')).toEqual([]);
  });

  it('splits multi-release changelogs on level-2 headings and strips leading title', () => {
    const md = [
      '# Changelog',
      '',
      '## [2.116.14] - 2026-08-01',
      '- fix: thing A',
      '',
      '## [2.116.13] - 2026-07-20',
      '- feat: thing B',
    ].join('\n');

    const sections = parseChangelogSections(md);
    expect(sections).toHaveLength(2);
    expect(sections[0]?.heading).toBe('[2.116.14] - 2026-08-01');
    expect(sections[0]?.body).toContain('fix: thing A');
    expect(sections[1]?.heading).toBe('[2.116.13] - 2026-07-20');
    expect(sections[1]?.searchText).toContain('thing b');
  });

  it('falls back to paragraph chunks when no level-2 headings exist', () => {
    const block = 'A'.repeat(2500);
    const md = [block, block, block, block].join('\n\n');
    const sections = parseChangelogSections(md);
    expect(sections.length).toBeGreaterThan(1);
    expect(sections.every((s) => s.heading === undefined)).toBe(true);
  });
});
