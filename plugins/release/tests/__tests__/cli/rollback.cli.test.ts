import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { saveSnapshot } from '../../../src/core/rollback.js';
import rollbackCommand from '../../../src/cli/commands/rollback.js';
import { initTempGitRepo, type TempGitRepo } from '../helpers/fixture-helpers.js';

interface RollbackFlags {
  json?: boolean;
  'dry-run'?: boolean;
}

let repo: TempGitRepo;
let pkgJsonPath: string;

beforeEach(async () => {
  repo = initTempGitRepo('kb-rollback-cli-', {
    packages: [{ dir: 'packages/sdk', name: '@kb-labs/sdk', version: '1.0.0' }],
  });
  const pkgPath = repo.packagePaths['@kb-labs/sdk']!;
  pkgJsonPath = join(pkgPath, 'package.json');

  await saveSnapshot({
    cwd: repo.root,
    plan: {
      packages: [{
        name: '@kb-labs/sdk',
        path: pkgPath,
        gitRoot: repo.root,
        currentVersion: '1.0.0',
        nextVersion: '2.0.0',
        bump: 'major',
        isPublished: false,
      }],
      strategy: 'semver',
      registry: 'http://127.0.0.1:1',
      rollbackEnabled: true,
      channel: 'stable',
    },
  });

  const manifest = JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as Record<string, unknown>;
  manifest.version = '2.0.0';
  writeFileSync(pkgJsonPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
});

afterEach(() => {
  repo.cleanup();
});

describe('release:rollback', () => {
  it('ROLL-01: restores snapshot and returns a successful command result', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await rollbackCommand.execute(ctx as never, mockCLIInput<RollbackFlags>());

    expect(result).toEqual({ message: 'Rollback completed' });
    const restored = JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as { version: string };
    expect(restored.version).toBe('1.0.0');
  });

  it('ROLL-02: --json outputs structured result', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await rollbackCommand.execute(ctx as never, mockCLIInput<RollbackFlags>({ flags: { json: true } }));

    expect(result).toEqual({ message: 'Rollback completed' });
    const restored = JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as { version: string };
    expect(restored.version).toBe('1.0.0');
  });

  it('ROLL-03: --dry-run shows intent without restoring snapshot', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await rollbackCommand.execute(ctx as never, mockCLIInput<RollbackFlags>({ flags: { 'dry-run': true } }));

    expect(result).toMatchObject({ summary: 'Rollback last release from backup snapshot', operations: expect.any(Array) });
    expect(captured.infos[0]?.message).toContain('Dry-run');
    const untouched = JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as { version: string };
    expect(untouched.version).toBe('2.0.0');
  });
});
