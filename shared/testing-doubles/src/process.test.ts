import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveTestServicesBinary } from './process.js';

const tempDirs: string[] = [];
const originalEnv = process.env.KB_TESTSERVICES_BIN;

afterEach(() => {
  if (originalEnv === undefined) {
    delete process.env.KB_TESTSERVICES_BIN;
  } else {
    process.env.KB_TESTSERVICES_BIN = originalEnv;
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('resolveTestServicesBinary', () => {
  it('returns an explicit override path when it exists and throws when missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-ts-bin-'));
    tempDirs.push(dir);
    const bin = join(dir, 'kb-testservices');
    writeFileSync(bin, '');

    expect(resolveTestServicesBinary(bin)).toBe(bin);
    expect(() => resolveTestServicesBinary(join(dir, 'missing'))).toThrow(
      /binary not found at explicit path/,
    );
  });

  it('honors KB_TESTSERVICES_BIN and throws when it points to a missing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-ts-env-'));
    tempDirs.push(dir);
    const bin = join(dir, 'kb-testservices');
    writeFileSync(bin, '');

    process.env.KB_TESTSERVICES_BIN = bin;
    expect(resolveTestServicesBinary()).toBe(bin);

    process.env.KB_TESTSERVICES_BIN = join(dir, 'does-not-exist');
    expect(() => resolveTestServicesBinary()).toThrow(/KB_TESTSERVICES_BIN/);
  });

  it('discovers the workspace binary when no override is set', () => {
    delete process.env.KB_TESTSERVICES_BIN;
    const discovered = resolveTestServicesBinary();
    expect(discovered).toContain('kb-testservices');
  }, 60_000);
});
