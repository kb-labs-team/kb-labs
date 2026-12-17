import { ErrorEnvelopeError } from '@kb-labs/core-platform';
import { getCatalogEntry } from '@kb-labs/core-platform/error-envelope';
import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireProjectContext } from '../project-context.js';

afterEach(() => vi.unstubAllEnvs());

describe('requireProjectContext', () => {
  it('returns a registered project root', () => {
    expect(requireProjectContext('/workspace/project', '/outside')).toBe('/workspace/project');
  });

  it('raises the catalogued project error when the root is absent', () => {
    let caught: unknown;
    try {
      requireProjectContext(undefined, '/workspace/unregistered');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ErrorEnvelopeError);
    if (caught instanceof ErrorEnvelopeError) {
      const entry = getCatalogEntry('KB_PROJECT_UNKNOWN');
      const values = { path: '/workspace/unregistered' };
      expect(caught.envelope).toMatchObject({
        code: 'KB_PROJECT_UNKNOWN',
        message: entry.message.replace('{path}', values.path),
        hint: entry.hint.replace('{path}', values.path),
      });
    }
  });

  // case: S-051.1
  it('redacts the active HOME prefix in the catalogued project error', () => {
    vi.stubEnv('HOME', '/fixture/home');
    let caught: unknown;
    try {
      requireProjectContext(undefined, '/fixture/home/unregistered');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ErrorEnvelopeError);
    if (caught instanceof ErrorEnvelopeError) {
      const entry = getCatalogEntry('KB_PROJECT_UNKNOWN');
      expect(caught.envelope.details).toMatchObject({ path: '~/unregistered' });
      expect(caught.envelope.message).toBe(entry.message.replace('{path}', '~/unregistered'));
      expect(caught.envelope.hint).toBe(entry.hint.replace('{path}', '~/unregistered'));
      expect(caught.envelope.cause).toBeUndefined();
    }
  });

  // case: S-051.1
  it('redacts canonical HOME paths when HOME is a symlink alias', async () => {
    const root = await mkdtemp(join(tmpdir(), 'project-registry-home-alias-'));
    const canonicalHome = join(root, 'canonical-home');
    const homeAlias = join(root, 'home-alias');
    await mkdir(canonicalHome);
    await symlink(canonicalHome, homeAlias, process.platform === 'win32' ? 'junction' : 'dir');
    vi.stubEnv('HOME', homeAlias);
    try {
      const canonicalProject = join(await realpath(canonicalHome), 'unregistered');
      let caught: unknown;
      try {
        requireProjectContext(undefined, canonicalProject);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ErrorEnvelopeError);
      if (caught instanceof ErrorEnvelopeError) {
        const entry = getCatalogEntry('KB_PROJECT_UNKNOWN');
        expect(caught.envelope.details).toMatchObject({ path: '~/unregistered' });
        expect(caught.envelope.message).toBe(entry.message.replace('{path}', '~/unregistered'));
        expect(caught.envelope.hint).toBe(entry.hint.replace('{path}', '~/unregistered'));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-051.1
  it('redacts HOME at punctuation boundaries without matching a sibling directory prefix', () => {
    vi.stubEnv('HOME', '/fixture/home');
    const resolveError = (path: string): ErrorEnvelopeError => {
      try {
        requireProjectContext(undefined, path);
      } catch (error) {
        if (error instanceof ErrorEnvelopeError) { return error; }
        throw error;
      }
    };
    const entry = getCatalogEntry('KB_PROJECT_UNKNOWN');

    for (const delimiter of [':', ',', ';', '.', ')', ']', '}', '"', "'"]) {
      const path = `/fixture/home${delimiter}suffix`;
      const error = resolveError(path);
      expect(error.envelope.details).toMatchObject({ path: `~${delimiter}suffix` });
      expect(error.envelope.message).toBe(entry.message.replace('{path}', `~${delimiter}suffix`));
      expect(error.envelope.hint).toBe(entry.hint.replace('{path}', `~${delimiter}suffix`));
    }

    const sibling = '/fixture/home-other/project';
    const siblingError = resolveError(sibling);
    expect(siblingError.envelope.details).toMatchObject({ path: sibling });
    expect(siblingError.envelope.message).toBe(entry.message.replace('{path}', sibling));
    expect(siblingError.envelope.hint).toBe(entry.hint.replace('{path}', sibling));
  });
});
