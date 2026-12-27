import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import { createBackup } from '../../src/core/index.js';
import backupsCommand from '../../src/cli/commands/backups.js';

describe('@kb-labs/devlink backups CLI command', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  function makeRootDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kb-devlink-backups-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // audit: devlink backups lists empty state in text and json modes against real filesystem
  it('lists no backups when backup directory does not exist', async () => {
    const rootDir = makeRootDir();
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/devlink', host: 'cli', cwd: rootDir });
    cleanups.push(cleanup);

    const textResult = await backupsCommand.execute(ctx, { argv: [], flags: { json: false } });
    expect(textResult).toEqual({ backups: [] });
    expect(ctx.ui.info).toHaveBeenCalledWith(
      'No backups found. Backups are created automatically before each switch.',
    );

    const jsonResult = await backupsCommand.execute(ctx, { argv: [], flags: { json: true } });
    expect(jsonResult).toEqual({ backups: [] });
  });

  // audit: devlink backups lists real backup metadata and restores mutated files byte-for-byte
  it('lists created backups and restores a modified package.json from backup', async () => {
    const rootDir = makeRootDir();
    const pkgPath = join(rootDir, 'package.json');
    const originalContent = JSON.stringify({ name: '@kb-labs/demo', version: '1.0.0' }, null, 2) + '\n';
    writeFileSync(pkgPath, originalContent, 'utf-8');

    const backup = createBackup(rootDir, [pkgPath], 'switch to local', 'npm');

    // Mutate the file after taking the backup so restore has observable effect
    const mutatedContent = JSON.stringify({ name: '@kb-labs/demo', version: '2.0.0' }, null, 2) + '\n';
    writeFileSync(pkgPath, mutatedContent, 'utf-8');

    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/devlink', host: 'cli', cwd: rootDir });
    cleanups.push(cleanup);

    const listResult = await backupsCommand.execute(ctx, { argv: [], flags: { json: false } });
    expect(listResult).toMatchObject({
      backups: [
        expect.objectContaining({
          id: backup.id,
          description: 'switch to local',
          modeAtBackup: 'npm',
          files: [pkgPath],
        }),
      ],
    });
    expect(ctx.ui.success).toHaveBeenCalledWith(
      '1 backup(s) available',
      expect.objectContaining({ title: 'DevLink — Backups' }),
    );

    const restoreResult = await backupsCommand.execute(ctx, {
      argv: [],
      flags: { restore: backup.id, json: true },
    });
    expect(restoreResult).toMatchObject({ restored: 1 });
    expect(readFileSync(pkgPath, 'utf-8')).toBe(originalContent);
  });

  // audit: devlink backups returns structured failure envelope when restoring an unknown backup id
  it('returns an error envelope when backup id does not exist', async () => {
    const rootDir = makeRootDir();
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/devlink', host: 'cli', cwd: rootDir });
    cleanups.push(cleanup);

    const result = await backupsCommand.execute(ctx, {
      argv: [],
      flags: { restore: 'missing-backup-id', json: true },
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_UNEXPECTED',
        message: 'An unexpected error occurred.',
        correlationId: expect.any(String),
      },
    });
  });
});
