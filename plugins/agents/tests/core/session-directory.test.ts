import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { sessionDirectory } from '../../src/core/planning/session-directory.js';

describe('sessionDirectory', () => {
  const workingDir = '/tmp/kb-workspace';

  it('resolves valid session IDs inside .kb/agents/sessions', () => {
    const result = sessionDirectory(workingDir, 'session_2026-12.abc');
    expect(result).toBe(path.resolve(workingDir, '.kb', 'agents', 'sessions', 'session_2026-12.abc'));
  });

  it('rejects empty, overly long, dot, traversal, separator, null, and invalid character IDs', () => {
    const invalidIds = [
      '',
      '.',
      '..',
      'a'.repeat(201),
      '../escape',
      'a/b',
      'a\\b',
      'bad\0id',
      'has space',
      'semi;colon',
      'unicode-ф',
    ];

    for (const id of invalidIds) {
      expect(() => sessionDirectory(workingDir, id)).toThrow('Invalid session ID');
    }
  });

  it('allows the maximum length of 200 valid characters', () => {
    const id = 'a'.repeat(200);
    expect(sessionDirectory(workingDir, id)).toBe(path.resolve(workingDir, '.kb', 'agents', 'sessions', id));
  });
});
