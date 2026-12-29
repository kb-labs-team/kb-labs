import { afterEach, describe, expect, it } from 'vitest';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { QUALITY_ERROR_CODES } from '../../src/contracts/index.js';
import providersRefreshHandler from '../../src/rest/handlers/providers-refresh-handler.js';
import standardsHandler from '../../src/rest/handlers/standards-handler.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.4 — REST `POST /v1/plugins/quality/providers/refresh`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.4
  it('blocks `viewer` with `403 KB_AUTH_FORBIDDEN` (0 shell executions) and allows `developer` to refresh Knip findings', async () => {
    let knipRuns = 0;
    let knipUnusedFiles = ['src/dead.ts'];

    const ws = await createTempQualityWorkspace({
      role: 'developer',
      shellInterceptor: (cmd) => {
        if (cmd === 'knip' || cmd.endsWith('/knip')) {
          knipRuns += 1;
          return {
            code: knipUnusedFiles.length > 0 ? 1 : 0,
            stdout: JSON.stringify({ files: knipUnusedFiles, issues: [] }),
            stderr: '',
            ok: knipUnusedFiles.length === 0,
          };
        }
        return null;
      },
    });
    workspaces.push(ws);

    await ws.writeRawFile('knip.json', '{}\n');
    await ws.writeRawFile('src/index.ts', 'export const live = 1;\n');
    await ws.writeRawFile('src/dead.ts', 'export const dead = 2;\n');
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed knip workspace']);

    const viewer = ws.withRole('viewer');
    await expect(
      providersRefreshHandler.execute(viewer.ctx, { body: { provider: 'knip' } }),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
    expect(knipRuns).toBe(0);

    const refreshRes = await providersRefreshHandler.execute(ws.ctx, {
      body: { provider: 'knip' },
    });
    expect(refreshRes.ok).toBe(true);
    expect(knipRuns).toBe(1);
    expect(refreshRes.providers.find((p) => p.id === 'knip')?.status).toBe('ready');

    const stdV1 = await standardsHandler.execute(ws.ctx, {});
    const knipFileStd = stdV1.standards.find((s) => s.provider === 'knip' && s.id.includes('file'));
    expect(knipFileStd).toMatchObject({ status: 'breached', currentCount: 1 });

    knipUnusedFiles = [];
    await providersRefreshHandler.execute(ws.ctx, { body: { provider: 'knip' } });
    expect(knipRuns).toBe(2);

    const stdV2 = await standardsHandler.execute(ws.ctx, {});
    expect(stdV2.standards.find((s) => s.id === knipFileStd?.id)).toMatchObject({
      status: 'met',
      currentCount: 0,
    });
  });

  // case: S-475.4
  it('rejects unsupported provider names with `400 KB_RUNTIME_INPUT_INVALID`', async () => {
    const ws = await createTempQualityWorkspace({ role: 'developer' });
    workspaces.push(ws);

    const executeRaw = providersRefreshHandler.execute as (
      ctx: PluginContextV3,
      input: unknown,
    ) => Promise<unknown>;

    await expect(
      executeRaw(ws.ctx, { body: { provider: 'eslint' } }),
    ).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
      statusCode: 400,
    });
  });
});
