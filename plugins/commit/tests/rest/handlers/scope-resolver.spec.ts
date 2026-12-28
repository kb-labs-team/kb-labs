import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveScopePath } from '../../../src/rest/handlers/scope-resolver.js';
import { resolveDiffFile } from '../../../src/core/contained-path.js';

describe('commit scope and diff containment', () => {
  let base: string;
  let scope: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'commit-scope-')));
    scope = join(base, 'plugins', 'mind');
    mkdirSync(join(scope, '.git'), { recursive: true });
    writeFileSync(join(scope, '.git', 'config'), 'private');
    writeFileSync(join(scope, 'README.md'), 'public');
    symlinkSync(base, join(scope, 'outside'));
    symlinkSync(join(scope, '.git'), join(scope, 'metadata'));
  });

  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it('resolves root, configured IDs and relative scopes', () => {
    const scopes = [{ id: 'mind', label: 'Mind', path: 'plugins/mind' }];
    expect(resolveScopePath(base)).toBe(base);
    expect(resolveScopePath(base, '.')).toBe(base);
    expect(resolveScopePath(base, 'mind', scopes)).toBe(scope);
    expect(resolveScopePath(base, 'plugins/mind', scopes)).toBe(scope);
    expect(resolveDiffFile(scope, 'README.md')).toBe(join(scope, 'README.md'));
    expect(resolveDiffFile(scope, 'removed/file.ts')).toBeUndefined();
  });

  it('rejects unsafe scope IDs and configured targets', () => {
    for (const path of ['..', 'outside', base, '.git', 'metadata', 'README.md']) {
      expect(() => resolveScopePath(scope, path)).toThrow(/Invalid commit path/);
      expect(() => resolveScopePath(scope, 'alias', [{ id: 'alias', label: 'Alias', path }]))
        .toThrow(/Invalid commit path/);
    }
  });

  it('rejects traversal, external links, and Git metadata before diff or fallback read', () => {
    symlinkSync(join(scope, '.git', 'config'), join(scope, 'alias'));
    symlinkSync(join(base, 'missing'), join(scope, 'dangling'));
    for (const file of ['../file', 'dir/../README.md', join(base, 'file'), 'outside/missing',
      '.git/config', '.GIT/config', 'metadata/config', 'alias', 'dangling', '.']) {
      expect(() => resolveDiffFile(scope, file)).toThrow(/Invalid commit path/);
    }
  });
});
