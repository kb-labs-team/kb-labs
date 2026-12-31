import { describe, it, expect } from 'vitest';
import {
  validatePackageName,
  validateScope,
  validateAuthorHandle,
  validateSemver,
  runValidator,
} from '../src/validators.js';

describe('validators', () => {
  it('accepts good package names', () => {
    expect(validatePackageName('my-plugin')).toBeNull();
  });

  it('rejects uppercase', () => {
    expect(validatePackageName('MyPlugin')).not.toBeNull();
  });

  it('rejects reserved', () => {
    expect(validatePackageName('sdk')).not.toBeNull();
    expect(validatePackageName('core')).not.toBeNull();
  });

  it('accepts valid scopes', () => {
    expect(validateScope('@kb-labs')).toBeNull();
    expect(validateScope('')).toBeNull();
  });

  it('rejects bad scopes', () => {
    expect(validateScope('kb-labs')).not.toBeNull();
    expect(validateScope('@KB')).not.toBeNull();
  });

  it('semver', () => {
    expect(validateSemver('1.2.3')).toBeNull();
    expect(validateSemver('1.2')).not.toBeNull();
  });

  // case: S-478.8
  it('accepts valid canonical author handles', () => {
    expect(validateAuthorHandle('alice')).toBeNull();
    expect(validateAuthorHandle('my-org-2')).toBeNull();
    expect(validateAuthorHandle('ab')).toBeNull();
    expect(runValidator('authorHandle', 'alice')).toBeNull();
  });

  // case: S-478.8
  it('rejects invalid author handles', () => {
    const invalid = [
      '',
      'a',
      'Alice',
      '1alice',
      'alice-',
      'alice_dev',
      '../alice',
      'a'.repeat(33),
    ];
    for (const handle of invalid) {
      expect(validateAuthorHandle(handle), `expected "${handle}" to fail`).not.toBeNull();
      expect(runValidator('authorHandle', handle), `expected runValidator("${handle}") to fail`).not.toBeNull();
    }
  });

  // case: S-478.8
  it('rejects reserved author handles', () => {
    const reserved = [
      'kb-labs',
      'kblabs',
      'kb',
      'core',
      'sdk',
      'official',
      'system',
      'admin',
      'root',
      'registry',
      'marketplace',
    ];
    for (const handle of reserved) {
      const err = validateAuthorHandle(handle);
      expect(err, `expected reserved handle "${handle}" to fail`).not.toBeNull();
      expect(err).toMatch(/reserved/i);
    }
  });
});
