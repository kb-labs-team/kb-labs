import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertRelativePath, resolveDiffFile, resolveDirectory } from '../src/core/contained-path.js';

describe('contained-path', () => {
  // audit: F-PL-01
  it('allows normal relative files inside scope and rejects traversal, symlinks, and .git/', () => {
    const root = mkdtempSync(join(tmpdir(), 'kb-contained-path-'));
    const outside = mkdtempSync(join(tmpdir(), 'kb-contained-outside-'));
    try {
      const target = join(root, 'a.ts');
      writeFileSync(target, 'export const ok = true;\n');
      const outsideFile = join(outside, 'secret.txt');
      writeFileSync(outsideFile, 'nope\n');
      symlinkSync(outsideFile, join(root, 'escape.txt'));

      expect(resolveDiffFile(root, 'a.ts')).toBe(realpathSync.native(target));
      expect(resolveDirectory(root, '.')).toBe(realpathSync.native(root));
      expect(() => assertRelativePath('../outside/secret.txt')).toThrow();
      expect(() => assertRelativePath('.git/config')).toThrow();
      expect(() => resolveDiffFile(root, 'escape.txt')).toThrow();
      expect(() => resolveDiffFile(root, '../outside/secret.txt')).toThrow();
      expect(() => resolveDiffFile(root, '.git/config')).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
