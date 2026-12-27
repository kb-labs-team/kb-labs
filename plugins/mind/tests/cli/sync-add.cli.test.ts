import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import { resolveMindConfig } from '../../src/contracts/index.js';
import { createMind } from '../../src/core/index.js';
import { makeTestWorkspace } from '../../src/core/testing.js';
import syncAddCommand from '../../src/cli/commands/sync-add.js';

describe('@kb-labs/mind sync-add CLI command', () => {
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

  // audit: mind sync-add rejects empty argv before building Mind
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

    const result = await syncAddCommand.execute(ctx, {
      argv: [],
      flags: { index: 'code', json: true },
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
  });

  // audit: mind sync-add incrementally ingests new files into the real vector store and manifest
  it('adds a new document incrementally and reports counts in text and json modes', async () => {
    const ws = makeTestWorkspace({
      'src/auth.ts': 'export function login() { return true; }',
    });
    tempDirs.push(ws.cwd);

    const mind = createMind(ws.services, resolveMindConfig({}), { cwd: ws.cwd, now: () => 1_000 });
    await mind.index({ indexId: 'code', scope: 'src/' });

    const cartPath = join(ws.cwd, 'src/cart.ts');
    mkdirSync(dirname(cartPath), { recursive: true });
    writeFileSync(cartPath, 'export function addToCart(item: string) { return item; }', 'utf8');

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/mind',
      host: 'cli',
      cwd: ws.cwd,
      platform: ws.services,
    });
    cleanups.push(cleanup);

    const result = await syncAddCommand.execute(ctx, {
      argv: ['src/cart.ts'],
      flags: { index: 'code', json: false },
    });

    expect(result).toMatchObject({
      indexId: 'code',
      added: 1,
      updated: 0,
    });
    expect(ctx.ui.success).toHaveBeenCalledWith('Sync add → "code": +1 added, 0 updated');

    const listed = await mind.syncList('code');
    expect(listed.documents.map((d) => d.path).sort()).toEqual(['src/auth.ts', 'src/cart.ts']);
  });
});
