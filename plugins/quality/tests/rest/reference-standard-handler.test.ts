import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  QUALITY_POLICY_PATH,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/index.js';
import referenceStandardHandler from '../../src/rest/handlers/reference-standard-handler.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.7 — REST `GET /v1/plugins/quality/references/standards/:id`', () => {
  const workspaces: TempQualityWorkspace[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.7
  it('resolves `budgets--prod-file-error` (`200`) and rejects unknown slugs (`404`), invalid characters (`400`), and missing `access` (`403`)', async () => {
    const ws = await createTempQualityWorkspace({ role: 'viewer' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 20, error: 40 },
        testFileLines: { warn: 80, error: 120 },
        maxNestingWarn: 5,
      },
    };
    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
    await ws.writeRawFile('src/oversized.ts', makeTsCodeLines(46));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed breached prod standard']);

    const resolved = await referenceStandardHandler.execute(ws.ctx, {
      params: { id: 'budgets--prod-file-error' },
    });
    expect(resolved).toMatchObject({
      id: 'budgets--prod-file-error',
      standardId: 'budgets:prod-file-error',
      domain: 'modularity',
      status: 'breached',
      currentCount: 1,
      ceilingCount: null,
    });
    expect((await ws.ctx.platform.activity!.snapshot({ view: 'history' })).records).toHaveLength(0);

    await expect(
      referenceStandardHandler.execute(ws.ctx, { params: { id: 'budgets--nonexistent' } }),
    ).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.NOT_FOUND,
      statusCode: 404,
    });

    for (const badId of ['budgets:prod/../../etc', 'bad slug!', '']) {
      await expect(
        referenceStandardHandler.execute(ws.ctx, { params: { id: badId } }),
      ).rejects.toMatchObject({
        code: QUALITY_ERROR_CODES.INVALID_INPUT,
        statusCode: 400,
      });
    }

    const noAccess = createTestContext({
      pluginId: '@kb-labs/quality',
      host: 'rest',
      cwd: ws.dir,
      caller: { authenticated: false, principalId: 'anon', principalType: 'user', permissions: [] },
    });
    cleanups.push(noAccess.cleanup);

    await expect(
      referenceStandardHandler.execute(noAccess.ctx, { params: { id: 'budgets--prod-file-error' } }),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
  });
});
