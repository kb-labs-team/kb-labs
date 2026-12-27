import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryCache } from '@kb-labs/sdk/adapters';
import { createTestContext } from '@kb-labs/sdk/testing';
import { createProjectPreviewStore } from '../../core/preview-store.js';
import listCommand from '../../commands/list.js';

describe('@kb-labs/preview list CLI command', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  function makeTempCwd(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kb-preview-list-'));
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

  // audit: preview list prints empty-state message when no tunnels exist for active project
  it('returns empty tunnels list and prints info message in text mode', async () => {
    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/preview',
      pluginVersion: '0.1.0',
      projectId: 'proj-empty',
      cwd: makeTempCwd(),
      host: 'cli',
      platform: { cache: new InMemoryCache() },
    });
    cleanups.push(cleanup);

    const result = await listCommand.execute(ctx, { argv: [], flags: { json: false } });
    expect(result).toEqual({ tunnels: [] });
    expect(ctx.ui.info).toHaveBeenCalledWith('No preview URLs found for this project.');
  });

  // audit: preview list isolates tunnels by projectId and renders json and text summaries
  it('lists only the active project tunnels in json and text modes', async () => {
    const cwd = makeTempCwd();
    const cache = new InMemoryCache();
    const alpha = createTestContext({
      pluginId: '@kb-labs/preview',
      pluginVersion: '0.1.0',
      projectId: 'proj-alpha',
      cwd,
      host: 'cli',
      platform: { cache },
    });
    const beta = createTestContext({
      pluginId: '@kb-labs/preview',
      pluginVersion: '0.1.0',
      projectId: 'proj-beta',
      cwd,
      host: 'cli',
      platform: { cache },
    });
    cleanups.push(alpha.cleanup, beta.cleanup);

    const storeA = createProjectPreviewStore(alpha.ctx, { defaultPreviewDomain: 'previews.kb.test' });
    const storeB = createProjectPreviewStore(beta.ctx, { defaultPreviewDomain: 'previews.kb.test' });

    const createdA = await storeA.start('proj-alpha', { port: 3000, name: 'alpha-web', ttlMinutes: 30 });
    await storeB.start('proj-beta', { port: 4000, name: 'beta-api', ttlMinutes: 30 });

    const jsonResult = await listCommand.execute(alpha.ctx, { argv: [], flags: { json: true } });
    expect(jsonResult.tunnels).toHaveLength(1);
    expect(jsonResult.tunnels[0]?.id).toBe(createdA.id);
    expect(alpha.ctx.ui.success).not.toHaveBeenCalled();

    await listCommand.execute(alpha.ctx, { argv: [], flags: { json: false } });
    expect(alpha.ctx.ui.success).toHaveBeenCalledWith(
      'Found 1 preview URL(s)',
      expect.objectContaining({
        sections: [
          {
            items: [`${createdA.id} [active] ${createdA.url} -> 127.0.0.1:3000`],
          },
        ],
      }),
    );
  });
});
