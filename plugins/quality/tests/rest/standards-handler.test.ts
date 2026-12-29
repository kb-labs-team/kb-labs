import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_POLICY_PATH,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/index.js';
import standardsHandler from '../../src/rest/handlers/standards-handler.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.2 & S-475.7 — REST `GET /v1/plugins/quality/standards`', () => {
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

  // case: S-475.2
  it('reports builtin breaches, diff-guard standards, and unavailable/not-scanned external providers honestly with 0 Activity records', async () => {
    const ws = await createTempQualityWorkspace({
      role: 'viewer',
      envVars: { PATH: '/usr/bin:/bin' },
    });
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
    await ws.writeRawFile('devkit.yaml', 'schemaVersion: 2\nworkspace:\n  categories: {}\npresets: {}\n');
    await ws.writeRawFile('knip.json', '{}\n');
    await ws.writeRawFile('src/oversized.ts', makeTsCodeLines(48));
    await ws.writeRawFile('src/clean.test.ts', makeTsCodeLines(10));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed repo with stripped provider PATH']);

    const res = await standardsHandler.execute(ws.ctx, {});

    expect(res.providers.find((p) => p.id === 'builtin')?.status).toBe('ready');
    expect(res.providers.find((p) => p.id === 'diff-guard')?.status).toBe('ready');
    expect(res.providers.find((p) => p.id === 'devkit')?.status).toBe('unavailable');
    expect(res.providers.find((p) => p.id === 'knip')?.status).toBe('not-scanned');

    const prodBudget = res.standards.find((s) => s.id === 'budgets:prod-file-error');
    expect(prodBudget).toMatchObject({
      provider: 'builtin',
      status: 'breached',
      currentCount: 1,
      canFreeze: true,
    });

    const testBudget = res.standards.find((s) => s.id === 'budgets:test-file-error');
    expect(testBudget).toMatchObject({
      provider: 'builtin',
      status: 'met',
      currentCount: 0,
    });

    const diffGuards = res.standards.filter((s) => s.provider === 'diff-guard');
    expect(diffGuards.length).toBeGreaterThan(0);
    expect(diffGuards.every((s) => s.status === 'diff-only' && s.enforcement === 'diff-only')).toBe(true);

    const knipStandards = res.standards.filter((s) => s.provider === 'knip');
    expect(knipStandards.length).toBeGreaterThan(0);
    expect(knipStandards.every((s) => s.status === 'not-scanned')).toBe(true);
    expect((await ws.ctx.platform.activity!.snapshot({ view: 'history' })).records).toHaveLength(0);
  });

  // case: S-475.7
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

    await expect(standardsHandler.execute(noAccess.ctx, {})).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
  });
});
