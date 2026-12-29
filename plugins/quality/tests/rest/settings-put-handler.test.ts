import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ACTIVITY_REF_KIND,
  QUALITY_POLICY_PATH,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/index.js';
import settingsPutHandler from '../../src/rest/handlers/settings-put-handler.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.4 & S-475.7 — REST `PUT /v1/plugins/quality/settings`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.4
  it('blocks `developer` with `403` and 0 disk mutations, and persists `.kb/quality.json` + `quality.policy.updated` event for `project-admin`', async () => {
    const ws = await createTempQualityWorkspace({ role: 'project-admin' });
    workspaces.push(ws);

    await ws.writeRawFile('src/legacy.ts', makeTsCodeLines(95));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed oversized file']);

    const desiredPolicy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 50, error: 80 },
        testFileLines: { warn: 180, error: 260 },
        maxNestingWarn: 5,
      },
    };

    const dev = ws.withRole('developer');
    await expect(
      settingsPutHandler.execute(dev.ctx, { body: { policy: desiredPolicy } }),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
    expect(await ws.rawFileExists(QUALITY_POLICY_PATH)).toBe(false);
    expect((await ws.ctx.platform.activity!.snapshot({ view: 'history' })).records).toHaveLength(0);

    const putRes = await settingsPutHandler.execute(ws.ctx, {
      body: {
        policy: desiredPolicy,
        applyCeilingTransition: 'freeze',
      },
    });
    expect(putRes.ok).toBe(true);
    expect(putRes.isWorkspaceWritable).toBe(true);
    expect(putRes.policy.ratchets['budgets:prod-file-error']?.entries).toEqual({
      'src/legacy.ts': 1,
    });

    const diskRaw = await ws.readRawFile(QUALITY_POLICY_PATH);
    expect(diskRaw).toBe(serializeQualityPolicy(putRes.policy));

    const history = await ws.ctx.platform.activity!.snapshot({ view: 'history' });
    expect(history.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          recordType: 'event',
          type: 'quality.policy.updated',
          references: [
            expect.objectContaining({
              entityRef: { kind: QUALITY_ACTIVITY_REF_KIND, id: 'budgets--prod-file-error' },
            }),
          ],
        }),
      ]),
    );
  });

  // case: S-475.4
  it('returns canonical `patchJson` without mutating disk on read-only filesystems', async () => {
    const ws = await createTempQualityWorkspace({ role: 'project-admin' });
    workspaces.push(ws);

    const baselineBytes = serializeQualityPolicy(DEFAULT_QUALITY_POLICY);
    await ws.writeRawFile(QUALITY_POLICY_PATH, baselineBytes);

    const roAdmin = ws.withRole('project-admin', { readOnlyWrites: true });
    const nextPolicy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 75, error: 150 },
        testFileLines: { warn: 200, error: 350 },
        maxNestingWarn: 5,
      },
    };

    const roRes = await settingsPutHandler.execute(roAdmin.ctx, {
      body: { policy: nextPolicy },
    });
    expect(roRes.ok).toBe(true);
    expect(roRes.isWorkspaceWritable).toBe(false);
    expect(roRes.patchJson).toBe(serializeQualityPolicy(nextPolicy));
    expect(await ws.readRawFile(QUALITY_POLICY_PATH)).toBe(baselineBytes);
  });
});
