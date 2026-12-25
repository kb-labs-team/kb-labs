import { describe, expect, it } from 'vitest';
import { isProtectedBranch, MANDATORY_PROTECTED_BRANCHES } from '../../src/core/analyzer/git-status.js';

describe('commit protectedBranches policy enforcement (ADR-0065)', () => {
  // case: S-418.4
  it('unions mandatory platform branches with configured project protectedBranches', () => {
    for (const branch of MANDATORY_PROTECTED_BRANCHES) {
      expect(isProtectedBranch(branch, [])).toBe(true);
    }
    expect(isProtectedBranch('custom-protected', ['custom-protected'])).toBe(true);
    expect(isProtectedBranch('CUSTOM-PROTECTED', ['custom-protected'])).toBe(true);
    expect(isProtectedBranch('release/v2.0', ['release/*'])).toBe(true);
    expect(isProtectedBranch('feature/abc', ['custom-protected', 'release/*'])).toBe(false);
  });
});
