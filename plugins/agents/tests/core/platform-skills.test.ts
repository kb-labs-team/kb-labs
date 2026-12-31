import { describe, expect, it } from 'vitest';
import { platformSkills } from '../../src/core/prompt/platform-skills.js';

describe('platformSkills', () => {
  it('bundles the expected canonical platform guides with non-empty content', () => {
    expect(platformSkills.size).toBe(2);
    expect([...platformSkills.keys()].sort()).toEqual([
      'kb-labs-create-plugin',
      'kb-labs-workflow',
    ]);

    for (const [name, content] of platformSkills.entries()) {
      expect(typeof content).toBe('string');
      expect(content.trim().length).toBeGreaterThan(50);
      expect(content).toContain(name);
    }
  });

  it('returns undefined for unknown skill names', () => {
    expect(platformSkills.get('does-not-exist')).toBeUndefined();
  });
});
