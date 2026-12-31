import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PROJECT_KEY,
  projectStorageKey,
  registeredProjectId,
} from '../../src/core/project-storage-key.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('registeredProjectId', () => {
  it('returns undefined for empty, whitespace, _default, and _platform values', () => {
    expect(registeredProjectId()).toBeUndefined();
    expect(registeredProjectId('')).toBeUndefined();
    expect(registeredProjectId('   ')).toBeUndefined();
    expect(registeredProjectId(DEFAULT_PROJECT_KEY)).toBeUndefined();
    expect(registeredProjectId('_platform')).toBeUndefined();
  });

  it('trims and returns real registered project IDs', () => {
    expect(registeredProjectId('  proj-123  ')).toBe('proj-123');
  });
});

describe('projectStorageKey', () => {
  it('prefers the registered project ID when supplied', () => {
    expect(projectStorageKey('/nonexistent/root', ' proj-abc ')).toBe('proj-abc');
  });

  it('hashes the realpath of an existing directory when unscoped', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-proj-key-'));
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-proj-link-')), 'alias');
    tempDirs.push(root, path.dirname(link));
    fs.symlinkSync(root, link);

    const real = fs.realpathSync(root);
    const expected = 'local:' + createHash('sha256').update(real).digest('hex');

    expect(projectStorageKey(root)).toBe(expected);
    expect(projectStorageKey(link)).toBe(expected);
    expect(projectStorageKey(root, DEFAULT_PROJECT_KEY)).toBe(expected);
    expect(projectStorageKey(root, '_platform')).toBe(expected);
  });

  it('falls back to path.resolve when the directory does not exist', () => {
    const missing = path.join(os.tmpdir(), 'kb-missing-project-dir-999999');
    const expected = 'local:' + createHash('sha256').update(path.resolve(missing)).digest('hex');

    expect(projectStorageKey(missing)).toBe(expected);
  });
});
