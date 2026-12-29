import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_POLICY_PATH,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/index.js';
import settingsGetHandler from '../../src/rest/handlers/settings-get-handler.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.4 — REST `GET /v1/plugins/quality/settings`', () => {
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

  // case: S-475.4
  it('returns default and persisted `policy`, `runtimeSettings`, and `providers` health for authorized readers', async () => {
    const ws = await createTempQualityWorkspace({
      role: 'viewer',
      config: { defaultWindow: '90d' },
    });
    workspaces.push(ws);

    await ws.writeRawFile('src/index.ts', 'export const ok = 1;\n');
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: initial commit without policy']);

    const defaultRes = await settingsGetHandler.execute(ws.ctx, {});
    expect(defaultRes.policyFileExists).toBe(false);
    expect(defaultRes.policyPath).toBe(QUALITY_POLICY_PATH);
    expect(defaultRes.policy.budgets.prodFileLines).toEqual(DEFAULT_QUALITY_POLICY.budgets.prodFileLines);
    expect(defaultRes.runtimeSettings.defaultWindow).toBe('90d');
    expect(defaultRes.providers.map((p) => p.id)).toEqual(
      expect.arrayContaining(['builtin', 'diff-guard', 'devkit', 'knip']),
    );

    const customPolicy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 60, error: 120 },
        testFileLines: { warn: 150, error: 250 },
        maxNestingWarn: 4,
      },
    };
    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(customPolicy));
    await ws.cache.clear();

    const persistedRes = await settingsGetHandler.execute(ws.ctx, {});
    expect(persistedRes.policyFileExists).toBe(true);
    expect(persistedRes.meta.isPolicyDirty).toBe(true);
    expect(persistedRes.policy.budgets).toEqual(customPolicy.budgets);
    expect((await ws.ctx.platform.activity!.snapshot({ view: 'history' })).records).toHaveLength(0);
  });

  // case: S-475.4
  it('rejects callers without `plugin:@kb-labs/quality:access` with `403 KB_AUTH_FORBIDDEN`', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const noAccess = createTestContext({
      pluginId: '@kb-labs/quality',
      host: 'rest',
      cwd: ws.dir,
      caller: { authenticated: false, principalId: 'anon', principalType: 'user', permissions: [] },
    });
    cleanups.push(noAccess.cleanup);

    await expect(settingsGetHandler.execute(noAccess.ctx, {})).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
  });
});
