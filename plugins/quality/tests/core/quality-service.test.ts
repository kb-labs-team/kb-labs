import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  QUALITY_POLICY_PATH,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/policy-store.js';
import {
  getQualityArchitecture,
  getQualityHotspots,
  getQualityOverview,
  getQualityStandards,
  resolveEffectiveWindow,
} from '../../src/core/quality-service.js';
import { createExecutionEnv } from '../../src/core/runtime-io.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('core/quality-service — window resolution, overview, architecture, standards, and 4 hotspot filters', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.2
  it('resolves effective windows from runtime settings or flags and rejects invalid windows', async () => {
    const ws = await createTempQualityWorkspace({ config: { defaultWindow: '90d' } });
    workspaces.push(ws);
    const env = await createExecutionEnv(ws.ctx);

    expect(resolveEffectiveWindow(env)).toBe('90d');
    expect(resolveEffectiveWindow(env, '')).toBe('90d');
    expect(resolveEffectiveWindow(env, '7d')).toBe('7d');
    expect(() => resolveEffectiveWindow(env, '14d')).toThrowError(
      expect.objectContaining({ code: QUALITY_ERROR_CODES.INVALID_INPUT }),
    );
  });

  // case: S-475.2
  it('serves overview, architecture, standards, and hotspots across all 4 filters, zone, search, and limit', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 20, error: 40 },
        testFileLines: { warn: 40, error: 80 },
        maxNestingWarn: 4,
      },
      zones: [
        { id: 'core', label: 'Core Engine', globs: ['packages/core/**'], layer: 0, allowOnly: [] },
        { id: 'api', label: 'HTTP API', globs: ['packages/api/**'], layer: 1, allowOnly: ['core'] },
      ],
    };
    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
    await ws.writeRawFile('packages/core/package.json', JSON.stringify({ name: '@acme/core' }));
    await ws.writeRawFile('packages/core/src/calm.ts', makeTsCodeLines(8));
    await ws.writeRawFile(
      'packages/core/src/deep.ts',
      'export function f(x: number) {\n  if (x) {\n    if (x > 1) {\n      if (x > 2) {\n        if (x > 3) {\n          return x;\n        }\n      }\n    }\n  }\n  return 0;\n}\n',
    );
    await ws.writeRawFile('packages/api/package.json', JSON.stringify({ name: '@acme/api' }));
    await ws.writeRawFile('packages/api/src/giant-controller.ts', makeTsCodeLines(30));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: initial modules']);

    // Grow giant-controller.ts in a second commit so it leads fastest-growing
    await ws.writeRawFile('packages/api/src/giant-controller.ts', makeTsCodeLines(45));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: expand giant controller']);

    const env = await createExecutionEnv(ws.ctx);

    const overview = await getQualityOverview(env, '30d');
    expect(overview.verdict).toMatchObject({ tone: 'error', standardsBreached: 1 });
    expect(overview.metrics).toMatchObject({ prodFiles: 3, filesOverBudgetError: 1 });

    const arch = await getQualityArchitecture(env);
    expect(arch).toMatchObject({ source: 'policy-zones', configured: true });
    expect(arch.zones.map((z) => z.id)).toEqual(['core', 'api']);

    const standards = await getQualityStandards(env);
    expect(standards.standards.find((s) => s.id === 'budgets:prod-file-error')?.status).toBe('breached');

    const allHotspots = await getQualityHotspots(env, { filter: 'all' });
    expect(allHotspots.totalCount).toBe(3);

    const overBudget = await getQualityHotspots(env, { filter: 'over-budget' });
    expect(overBudget.items.map((i) => i.path)).toEqual(['packages/api/src/giant-controller.ts']);

    const overheating = await getQualityHotspots(env, { filter: 'overheating' });
    expect(overheating.items.map((i) => i.path)).toEqual(
      expect.arrayContaining(['packages/api/src/giant-controller.ts', 'packages/core/src/deep.ts']),
    );
    expect(overheating.items.some((i) => i.path.endsWith('calm.ts'))).toBe(false);

    const fastest = await getQualityHotspots(env, { filter: 'fastest-growing', limit: 1 });
    expect(fastest.items).toHaveLength(1);
    expect(fastest.items[0]?.path).toBe('packages/api/src/giant-controller.ts');

    const searched = await getQualityHotspots(env, { zone: 'core', search: 'DEEP' });
    expect(searched.items.map((i) => i.path)).toEqual(['packages/core/src/deep.ts']);
  });
});
