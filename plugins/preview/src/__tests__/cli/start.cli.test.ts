import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryCache } from '@kb-labs/sdk/adapters';
import { createTestContext } from '@kb-labs/sdk/testing';
import { PreviewValidationError } from '../../contracts/index.js';
import { getPreviewStoreFilePath } from '../../core/preview-store.js';
import startCommand from '../../commands/start.js';

describe('@kb-labs/preview start CLI command', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  function makeTempCwd(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kb-preview-start-'));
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

  // audit: preview start creates an active tunnel persisted with 0600 permissions and reports details
  it('starts a loopback preview tunnel, persists store with 0600 mode, and renders text/json output', async () => {
    const cwd = makeTempCwd();
    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/preview',
      pluginVersion: '0.1.0',
      projectId: 'proj-start',
      cwd,
      host: 'cli',
      platform: { cache: new InMemoryCache() },
    });
    cleanups.push(cleanup);

    const tunnel = await startCommand.execute(ctx, {
      argv: [],
      flags: {
        port: 4173,
        ttl: 30,
        name: 'docs-dev',
        host: '127.0.0.1',
        path: '/docs',
        domain: 'previews.kb.test',
        json: false,
      },
    });

    expect(tunnel).toMatchObject({
      projectId: 'proj-start',
      name: 'docs-dev',
      targetHost: '127.0.0.1',
      targetPort: 4173,
      path: '/docs',
      status: 'active',
    });
    expect(tunnel.url).toMatch(/^https:\/\/[a-z0-9-]+\.previews\.kb\.test$/);
    expect(statSync(getPreviewStoreFilePath(cwd)).mode & 0o777).toBe(0o600);
    expect(ctx.ui.success).toHaveBeenCalledWith(
      `Preview ready: ${tunnel.url}`,
      expect.objectContaining({
        sections: [
          {
            items: [
              `id: ${tunnel.id}`,
              'target: 127.0.0.1:4173/docs',
              `expiresAt: ${tunnel.expiresAt}`,
            ],
          },
        ],
      }),
    );

    const jsonTunnel = await startCommand.execute(ctx, {
      argv: [],
      flags: {
        port: 5173,
        ttl: 15,
        host: 'localhost',
        path: '/',
        domain: 'previews.kb.test',
        json: true,
      },
    });
    expect(jsonTunnel.status).toBe('active');
    expect(ctx.ui.success).toHaveBeenCalledTimes(1);
  });

  // audit: preview start refuses non-loopback hosts and reserved platform ports via real validation
  it('rejects non-loopback target hosts and reserved ports', async () => {
    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/preview',
      pluginVersion: '0.1.0',
      projectId: 'proj-refuse',
      cwd: makeTempCwd(),
      host: 'cli',
      platform: { cache: new InMemoryCache() },
    });
    cleanups.push(cleanup);

    await expect(
      startCommand.execute(ctx, {
        argv: [],
        flags: {
          port: 3000,
          ttl: 30,
          host: '0.0.0.0',
          path: '/',
          json: true,
        },
      }),
    ).rejects.toMatchObject({ code: 'KB_HOST_EXPOSURE_REFUSED' });

    await expect(
      startCommand.execute(ctx, {
        argv: [],
        flags: {
          port: 5050,
          ttl: 30,
          host: '127.0.0.1',
          path: '/',
          json: true,
        },
      }),
    ).rejects.toBeInstanceOf(PreviewValidationError);
  });
});
