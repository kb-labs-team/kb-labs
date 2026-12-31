import { describe, expect, it } from 'vitest';
import {
  RESERVED_AUTHOR_HANDLES,
  canonicalizeAuthorHandle,
  isReservedAuthorHandle,
  validateAuthorHandle,
} from '../author-handle.js';

describe('author-handle', () => {
  it('canonicalizes whitespace and uppercase letters', () => {
    expect(canonicalizeAuthorHandle('  Alice-Dev  ')).toBe('alice-dev');
    expect(canonicalizeAuthorHandle('HUB99')).toBe('hub99');
    expect(canonicalizeAuthorHandle('')).toBe('');
  });

  it('accepts valid 2-32 character lowercase handles starting with a letter', () => {
    expect(validateAuthorHandle('ab')).toBeNull();
    expect(validateAuthorHandle('a1')).toBeNull();
    expect(validateAuthorHandle('alice-dev-42')).toBeNull();
    expect(validateAuthorHandle(`a${'b'.repeat(30)}9`)).toBeNull();
  });

  it('rejects empty, too-short, too-long, uppercase, or malformed handles', () => {
    expect(validateAuthorHandle('')).toBe('author handle is required');
    expect(validateAuthorHandle('a')).toMatch(/2-32 chars/);
    expect(validateAuthorHandle('1abc')).toMatch(/2-32 chars/);
    expect(validateAuthorHandle('-abc')).toMatch(/2-32 chars/);
    expect(validateAuthorHandle('abc-')).toMatch(/2-32 chars/);
    expect(validateAuthorHandle('Alice')).toMatch(/2-32 chars/);
    expect(validateAuthorHandle('alice_dev')).toMatch(/2-32 chars/);
    expect(validateAuthorHandle('a'.repeat(33))).toMatch(/2-32 chars/);
  });

  it('rejects reserved handles case-insensitively', () => {
    for (const reserved of RESERVED_AUTHOR_HANDLES) {
      expect(isReservedAuthorHandle(reserved)).toBe(true);
      expect(isReservedAuthorHandle(`  ${reserved.toUpperCase()}  `)).toBe(true);
      expect(validateAuthorHandle(reserved)).toBe(`author handle "${reserved}" is reserved`);
    }
    expect(isReservedAuthorHandle('alice-dev')).toBe(false);
  });
});
