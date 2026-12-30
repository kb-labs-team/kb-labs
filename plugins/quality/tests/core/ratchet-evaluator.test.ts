import { afterEach, describe, expect, it } from 'vitest';
import type { ExternalRatchetBridge } from '../../src/contracts/index.js';
import {
  buildDebtCeilingSummaries,
  evaluateExternalRatchetBridges,
  evaluateScopedStandard,
  type RawStandardFinding,
} from '../../src/core/ratchet-evaluator.js';
import { createExecutionEnv } from '../../src/core/runtime-io.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

function finding(scopeKey: string, idx = 0): RawStandardFinding {
  return {
    key: `${scopeKey}:${idx}`,
    scopeKey,
    kind: 'file',
    path: scopeKey,
    message: `violation in ${scopeKey}`,
  };
}

describe('core/ratchet-evaluator — scoped vs total allowances, 3 external bridge adapters, and ceiling summaries', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.4
  it('evaluates strict, scoped, and total ratchet allowances with accurate freeze/tighten/lock-strict flags', () => {
    const strictClean = evaluateScopedStandard({
      id: 's:clean',
      domain: 'modularity',
      title: 'Clean',
      rationale: 'r',
      provider: 'builtin',
      findings: [],
    });
    expect(strictClean).toMatchObject({ status: 'met', enforcement: 'strict', canFreeze: false, canLockStrict: false });

    const scopedUnder = evaluateScopedStandard({
      id: 's:scoped',
      domain: 'modularity',
      title: 'Scoped',
      rationale: 'r',
      provider: 'builtin',
      findings: [finding('src/a.ts')],
      ratchet: {
        granularity: 'scoped',
        initialTotal: 3,
        ceilingTotal: 2,
        lockedAt: '2026-12-29T00:00:00.000Z',
        entries: { 'src/a.ts': 1, 'src/b.ts': 1 },
      },
    });
    expect(scopedUnder).toMatchObject({
      status: 'under-ceiling',
      currentCount: 1,
      newBreachCount: 0,
      canTighten: true,
      canFreeze: false,
    });

    const scopedBreached = evaluateScopedStandard({
      id: 's:breached',
      domain: 'modularity',
      title: 'Breached',
      rationale: 'r',
      provider: 'builtin',
      findings: [finding('src/unlisted.ts')],
      ratchet: {
        granularity: 'scoped',
        initialTotal: 2,
        ceilingTotal: 2,
        lockedAt: '2026-12-29T00:00:00.000Z',
        entries: { 'src/a.ts': 2 },
      },
    });
    expect(scopedBreached).toMatchObject({ status: 'breached', newBreachCount: 1, canFreeze: true });

    const totalZeroed = evaluateScopedStandard({
      id: 's:total',
      domain: 'hygiene',
      title: 'Total',
      rationale: 'r',
      provider: 'knip',
      findings: [],
      ratchet: {
        granularity: 'total',
        initialTotal: 4,
        ceilingTotal: 2,
        lockedAt: '2026-12-29T00:00:00.000Z',
        entries: {},
      },
    });
    expect(totalZeroed).toMatchObject({ status: 'met', canLockStrict: true, canTighten: true });

    const summaries = buildDebtCeilingSummaries([strictClean, scopedUnder, scopedBreached, totalZeroed]);
    expect(summaries.map((s) => ({ id: s.standardId, status: s.status }))).toEqual([
      { id: 's:breached', status: 'breached' },
      { id: 's:scoped', status: 'burning-down' },
      { id: 's:total', status: 'zero-reached' },
    ]);
  });

  // case: S-475.4
  it('evaluates metric-map, array-map, and array-field external ratchet bridges plus missing/corrupt baselines', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    await ws.writeRawFile('b/metrics.json', '// JSONC supported\n{"entries":{"src/ui.tsx":{"rawBtn":2,"rawInput":1}}}\n');
    await ws.writeRawFile('b/arr-map.json', JSON.stringify({ entries: { '@acme/cli': ['flag-a', 'flag-b'] } }));
    await ws.writeRawFile(
      'b/arr-field.json',
      JSON.stringify({ items: [{ rule: 'no-raw', package: '@acme/web', reason: 'legacy' }, 'src/str.ts'] }),
    );
    await ws.writeRawFile('b/corrupt.json', '<<<NOT_JSON>>>');

    const bridges: ExternalRatchetBridge[] = [
      { id: 'ext:metric', title: 'Metrics', path: 'b/metrics.json', adapter: 'metric-map', initialTotal: 5 },
      { id: 'ext:arrmap', title: 'ArrMap', path: 'b/arr-map.json', adapter: 'array-map' },
      { id: 'ext:arrfield', title: 'ArrField', path: 'b/arr-field.json', adapter: 'array-field', field: 'items' },
      { id: 'ext:missing', title: 'Missing', path: 'b/missing.json', adapter: 'array-field' },
      { id: 'ext:corrupt', title: 'Corrupt', path: 'b/corrupt.json', adapter: 'metric-map' },
    ];

    const results = await evaluateExternalRatchetBridges(await createExecutionEnv(ws.ctx), bridges);
    const byId = new Map(results.map((r) => [r.id, r]));

    expect(byId.get('ext:metric')).toMatchObject({ status: 'under-ceiling', currentCount: 3, initialCount: 5 });
    expect(byId.get('ext:arrmap')).toMatchObject({ status: 'under-ceiling', currentCount: 2 });
    expect(byId.get('ext:arrfield')).toMatchObject({ status: 'under-ceiling', currentCount: 2 });
    expect(byId.get('ext:missing')).toMatchObject({ status: 'unavailable', enforcement: 'unavailable' });
    expect(byId.get('ext:corrupt')).toMatchObject({ status: 'error', enforcement: 'unavailable' });
  });
});
