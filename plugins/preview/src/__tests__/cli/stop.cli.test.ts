import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryCache } from '@kb-labs/sdk/adapters';
import { createTestContext } from '@kb-labs/sdk/testing';
import { PreviewNotFoundError, createProjectPreviewStore } from '../../core/preview-store.js';
import stopCommand from '../../commands/stop.js';

describe('@kb-labs/preview stop CLI command', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  function makeTempCwd(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kb-preview-stop-'));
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

  // audit: preview stop transitions an active tunnel to stopped and persists the change
  it('stops an active tunnel and prints status details in text mode', async () => {
    const cwd = makeTempCwd();
    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/preview',
      pluginVersion: '0.1.0',
      projectId: 'proj-stop',
      cwd,
      host: 'cli',
      platform: { cache: new InMemoryCache() },
    });
    cleanups.push(cleanup);

    const store = createProjectPreviewStore(ctx, { defaultPreviewDomain: 'previews.kb.test' });
    const started = await store.start('proj-stop', { port: 3000, name: 'api', ttlMinutes: 30 });

    const stopped = await stopCommand.execute(ctx, {
      argv: [],
      flags: { id: started.id, json: false },
    });

    expect(stopped.id).toBe(started.id);
    expect(stopped.status).toBe('stopped');
    expect(stopped.stoppedAt).toBeDefined();
    expect(ctx.ui.success).toHaveBeenCalledWith(
      `Preview stopped: ${started.id}`,
      expect.objectContaining({
        sections: [{ items: ['status: stopped', `url: ${started.url}`] }],
      }),
    );

    const reloaded = await store.get('proj-stop', started.id);
    expect(reloaded?.status).toBe('stopped');
  });

  // audit: preview stop throws PreviewNotFoundError for unknown or cross-project tunnel IDs
  it('throws PreviewNotFoundError when tunnel id does not exist in active project', async () => {
    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/preview',
      pluginVersion: '0.1.0',
      projectId: 'proj-stop-missing',
      cwd: makeTempCwd(),
      host: 'cli',
      platform: { cache: new InMemoryCache() },
    });
    cleanups.push(cleanup);

    await expect(
      stopCommand.execute(ctx, {
        argv: [],
        flags: { id: 'missing-tunnel-id', json: true },
      }),
    ).rejects.toBeInstanceOf(PreviewNotFoundError);
    expect(ctx.ui.success).not.toHaveBeenCalled();
  });
});
