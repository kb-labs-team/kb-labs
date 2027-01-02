import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertSafeDiscoverScope,
  assertSafeRelativePath,
  assertValidIndexId,
  isBinaryBuffer,
  isExcludedSecretFilePath,
  isStrictlyInside,
  readSafeWorkspaceTextFile,
} from '../../../src/core/path-policy.js';

const temps: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-mind-path-policy-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('mind path-policy', () => {
  // case: S-384.7
  it('validates indexId, relative paths, binary buffers, and strict containment including ..hidden names', () => {
    expect(assertValidIndexId('main_index-1')).toBe('main_index-1');
    expect(() => assertValidIndexId('../escape')).toThrow();
    expect(assertSafeRelativePath('docs/readme.md')).toBe('docs/readme.md');
    expect(() => assertSafeRelativePath('/etc/passwd')).toThrow();
    expect(isBinaryBuffer(Buffer.from([65, 0, 66]))).toBe(true);
    expect(isBinaryBuffer(Buffer.from('plain text'))).toBe(false);
    expect(isStrictlyInside('/repo', '/repo/..hidden.ts')).toBe(true);
    expect(isStrictlyInside('/repo', '/repo/../outside.ts')).toBe(false);
  });

  // case: S-384.7
  it('excludes secret and trailing-dot/space credential paths while keeping templates and sops config', () => {
    for (const secret of ['.env', '.env ', '.env.local', 'credentials.json.', 'secrets.yaml', '.git /config', '.kb./state.json', '.env.example.']) {
      expect(isExcludedSecretFilePath(secret)).toBe(true);
    }
    for (const allowed of ['.env.example', '.env.sample', '.env.template', '.sops.yaml', 'src/env.ts', 'src/secrets-manager.ts']) {
      expect(isExcludedSecretFilePath(allowed)).toBe(false);
    }
  });

  // case: S-384.7
  it('rejects negation patterns and symlink escapes in scope and reads', async () => {
    const cwd = makeTempDir();
    const outside = makeTempDir();
    mkdirSync(path.join(cwd, 'src'), { recursive: true });
    writeFileSync(path.join(cwd, 'src', 'ok.ts'), 'export const ok = true;\n');
    writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    symlinkSync(path.join(outside, 'secret.txt'), path.join(cwd, 'src', 'link.txt'));

    expect(() => assertSafeDiscoverScope(cwd, { exclude: ['!**/node_modules/**'] })).toThrow();
    expect(await readSafeWorkspaceTextFile(cwd, 'src/ok.ts')).toBe('export const ok = true;\n');
    expect(await readSafeWorkspaceTextFile(cwd, 'src/link.txt')).toBeNull();
    expect(await readSafeWorkspaceTextFile(cwd, '.env')).toBeNull();
    await expect(readSafeWorkspaceTextFile(cwd, '../outside.txt')).rejects.toThrow();
  });
});
