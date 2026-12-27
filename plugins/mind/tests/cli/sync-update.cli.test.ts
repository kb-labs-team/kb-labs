import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import { resolveMindConfig } from '../../src/contracts/index.js';
import { createMind } from '../../src/core/index.js';
import { makeTestWorkspace } from '../../src/core/testing.js';
import syncUpdateCommand from '../../src/cli/commands/sync-update.js';

describe('@kb-labs/mind sync-update CLI command', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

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

  // audit: mind sync-update rejects empty argv before building Mind
  it('returns KB_RUNTIME_INPUT_INVALID when no paths are provided', async () => {
    const ws = makeTestWorkspace({});
    tempDirs.push(ws.cwd);

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/mind',
      host: 'cli',
      cwd: ws.cwd,
      platform: ws.services,
    });
    cleanups.push(cleanup);

    const result = await syncUpdateCommand.execute(ctx, {
      argv: [],
      flags: { index: 'code', json: true },
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
  });

  // audit: mind sync-update replaces chunks for modified documents without duplicating entries
  it('updates an indexed document in place and reflects the new content in search', async () => {
    const ws = makeTestWorkspace({
      'src/auth.ts': 'export function login() { return oldTokenCheck(); }',
    });
    tempDirs.push(ws.cwd);

    const mind = createMind(ws.services, resolveMindConfig({}), { cwd: ws.cwd, now: () => 1_000 });
    await mind.index({ indexId: 'code', scope: 'src/' });

    writeFileSync(
      join(ws.cwd, 'src/auth.ts'),
      'export function login() { return verifySessionSignature(); }',
      'utf8',
    );

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/mind',
      host: 'cli',
      cwd: ws.cwd,
      platform: ws.services,
    });
    cleanups.push(cleanup);

    const result = await syncUpdateCommand.execute(ctx, {
      argv: ['src/auth.ts'],
      flags: { index: 'code', json: false },
    });

    expect(result).toMatchObject({
      indexId: 'code',
      updated: 1,
    });
    expect(ctx.ui.success).toHaveBeenCalledWith('Sync update → "code": 1 updated');

    const status = await mind.syncStatus('code');
    expect(status.documents).toBe(1);

    const found = await mind.search({ text: 'verifySessionSignature', indexId: 'code' });
    expect(found.results[0]?.file).toBe('src/auth.ts');
    expect(found.results[0]?.snippet).toContain('verifySessionSignature');
  });
});
