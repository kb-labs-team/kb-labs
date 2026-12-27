import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { upsertLockfile } from '../api/upsert-lockfile';
import { readLockfile } from '../lockfile/lockfile';

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-upsert-lockfile-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('upsertLockfile', () => {
  it('creates .kb/lock.json with schema metadata and provided references', async () => {
    const cwd = createTempWorkspace();
    const expectedPath = join(cwd, '.kb', 'lock.json');

    const result = await upsertLockfile({
      cwd,
      presetRef: '@kb-labs/org-preset@1.2.3',
      profileRef: 'default',
      policyBundle: 'strict-v1',
    });

    expect(result.created).toEqual([expectedPath]);
    expect(result.updated).toEqual([]);
    expect(result.actions).toEqual([{ kind: 'write', path: expectedPath }]);
    expect(result.warnings).toEqual([]);

    const persisted = await readLockfile(cwd);
    expect(persisted).toMatchObject({
      $schema: 'https://schemas.kb-labs.dev/lockfile.schema.json',
      schemaVersion: '1.0',
      orgPreset: '@kb-labs/org-preset@1.2.3',
      profile: 'default',
      policyBundle: 'strict-v1',
      hashes: {},
    });
    expect(typeof persisted?.generatedAt).toBe('string');
  });

  it('preserves unspecified fields and existing hashes when updating', async () => {
    const cwd = createTempWorkspace();
    const kbDir = join(cwd, '.kb');
    mkdirSync(kbDir, { recursive: true });
    writeFileSync(
      join(kbDir, 'lock.json'),
      JSON.stringify(
        {
          $schema: 'https://schemas.kb-labs.dev/lockfile.schema.json',
          schemaVersion: '1.0',
          orgPreset: '@kb-labs/existing@1.0.0',
          profile: 'ci',
          policyBundle: 'baseline',
          hashes: { 'kb.config.json': 'sha256:abc123' },
          generatedAt: '2026-01-01T00:00:00.000Z',
        },
        null,
        2,
      ),
      'utf8',
    );

    const result = await upsertLockfile({
      cwd,
      profileRef: 'production',
    });

    expect(result.created).toEqual([]);
    expect(result.updated).toEqual([join(kbDir, 'lock.json')]);
    expect(result.actions).toEqual([{ kind: 'update', path: join(kbDir, 'lock.json') }]);

    const persisted = await readLockfile(cwd);
    expect(persisted).toMatchObject({
      orgPreset: '@kb-labs/existing@1.0.0',
      profile: 'production',
      policyBundle: 'baseline',
      hashes: { 'kb.config.json': 'sha256:abc123' },
    });
  });

  it('reports planned actions without writing to disk in dryRun mode', async () => {
    const cwd = createTempWorkspace();
    const expectedPath = join(cwd, '.kb', 'lock.json');

    const createPlan = await upsertLockfile({
      cwd,
      presetRef: '@kb-labs/dry-run@1.0.0',
      dryRun: true,
    });
    expect(createPlan.created).toEqual([expectedPath]);
    expect(createPlan.actions).toEqual([{ kind: 'write', path: expectedPath }]);
    expect(existsSync(expectedPath)).toBe(false);

    await upsertLockfile({ cwd, presetRef: '@kb-labs/initial@1.0.0' });
    const beforeUpdate = readFileSync(expectedPath, 'utf8');

    const updatePlan = await upsertLockfile({
      cwd,
      presetRef: '@kb-labs/should-not-write@2.0.0',
      dryRun: true,
    });
    expect(updatePlan.updated).toEqual([expectedPath]);
    expect(updatePlan.actions).toEqual([{ kind: 'update', path: expectedPath }]);
    expect(readFileSync(expectedPath, 'utf8')).toBe(beforeUpdate);
  });

  it('warns when a deprecated .kb/lockfile.json exists', async () => {
    const cwd = createTempWorkspace();
    const kbDir = join(cwd, '.kb');
    mkdirSync(kbDir, { recursive: true });
    writeFileSync(join(kbDir, 'lockfile.json'), '{}', 'utf8');

    const result = await upsertLockfile({ cwd, profileRef: 'local' });

    expect(result.warnings).toEqual([
      'Deprecated lockfile found at .kb/lockfile.json, please migrate to .kb/lock.json',
    ]);
    expect(existsSync(join(kbDir, 'lock.json'))).toBe(true);
  });
});
