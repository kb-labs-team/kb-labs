import { describe, expect, it } from 'vitest';
import {
  INDEX_ID_PATTERN,
  indexIdSchema,
  isSafeRelativePath,
  optionalIndexIdSchema,
  optionalSafeRelativePathSchema,
  safeRelativePathSchema,
} from '../../../../src/contracts/schema/validation.js';

describe('mind contract validation schemas', () => {
  // case: S-384.7
  it('accepts valid indexIds and rejects traversal, separators, NUL, and leading punctuation', () => {
    expect(INDEX_ID_PATTERN.test('code_2027-main')).toBe(true);
    expect(indexIdSchema.parse('default')).toBe('default');
    expect(optionalIndexIdSchema.parse(undefined)).toBeUndefined();

    for (const bad of ['', '../escape', 'a/b', 'a\\b', 'bad\0id', '-leading', '.hidden', 'x'.repeat(65)]) {
      expect(indexIdSchema.safeParse(bad).success).toBe(false);
    }
  });

  // case: S-384.7
  it('accepts safe relative paths and rejects absolute, drive-prefixed, NUL, and parent traversal paths', () => {
    expect(safeRelativePathSchema.parse('src/core/mind.ts')).toBe('src/core/mind.ts');
    expect(safeRelativePathSchema.parse('src/..hidden.ts')).toBe('src/..hidden.ts');
    expect(optionalSafeRelativePathSchema.parse(undefined)).toBeUndefined();

    for (const bad of ['', '/etc/passwd', '\\windows\\system32', 'C:\\secret', '../secret', 'src/../secret', 'a\0b']) {
      expect(isSafeRelativePath(bad)).toBe(false);
      expect(safeRelativePathSchema.safeParse(bad).success).toBe(false);
    }
  });
});
