import { describe, expect, it } from 'vitest';
import { DEFAULT_QUALITY_POLICY, type QualityPolicy, type StandardViolationItem } from '../../src/contracts/index.js';
import {
  buildArchitectureFromDevkitGraph,
  type DevkitDepsPayload,
  type ScannedWorkspaceFile,
} from '../../src/core/index.js';

function makeScannedFile(path: string, packageName: string, role: 'prod' | 'test', codeLines: number): ScannedWorkspaceFile {
  return {
    path,
    language: 'TypeScript',
    role,
    zoneId: 'packages',
    zoneLabel: 'packages',
    packageName,
    size: codeLines * 20,
    mtime: 1,
    codeLines,
    commentLines: 0,
    blankLines: 0,
    maxIndent: 1,
    p95Indent: 1,
    deepLinesCount: 0,
    imports: [],
  };
}

describe('core/devkit-architecture — topological DAG layers, category shapes, boundaryRules, breaches, and circles', () => {
  // case: S-475.2
  it('returns null for empty package graphs and computes topological DAG layers 0 -> L+1 from string[] categories', () => {
    expect(buildArchitectureFromDevkitGraph({}, [], DEFAULT_QUALITY_POLICY)).toBeNull();
    expect(buildArchitectureFromDevkitGraph({ packages: [] }, [], DEFAULT_QUALITY_POLICY)).toBeNull();

    const payload: DevkitDepsPayload = {
      categories: ['plugins', 'sdk', 'core'],
      packages: [
        { name: '@acme/core', category: 'core', relPath: 'core/base' },
        {
          name: '@acme/sdk',
          category: 'sdk',
          relPath: 'sdk',
          boundaryRules: { allowedDeps: ['core'], forbiddenDeps: ['plugins'] },
        },
        {
          name: '@acme/plugin-ui',
          category: 'plugins',
          relPath: 'plugins/ui',
          boundaryRules: {
            allowedDeps: ['sdk'],
            forbiddenImports: ['node:*', 'axios'],
            isolatePeers: true,
          },
        },
      ],
      edges: [
        { from: '@acme/sdk', to: '@acme/core', allowed: true },
        { from: '@acme/plugin-ui', to: '@acme/sdk', allowed: true },
      ],
    };

    const files = [
      makeScannedFile('core/base/index.ts', '@acme/core', 'prod', 40),
      makeScannedFile('sdk/index.ts', '@acme/sdk', 'prod', 25),
      makeScannedFile('plugins/ui/page.tsx', '@acme/plugin-ui', 'prod', 60),
      makeScannedFile('plugins/ui/page.test.tsx', '@acme/plugin-ui', 'test', 20),
    ];

    const built = buildArchitectureFromDevkitGraph(payload, files, DEFAULT_QUALITY_POLICY)!;
    expect(built.zones.map((z) => ({ id: z.id, layer: z.layer }))).toEqual([
      { id: 'core', layer: 0 },
      { id: 'sdk', layer: 1 },
      { id: 'plugins', layer: 2 },
    ]);

    const pluginsZone = built.zones.find((z) => z.id === 'plugins')!;
    expect(pluginsZone).toMatchObject({
      prodLines: 60,
      testLines: 20,
      isolateSiblings: true,
      forbidNodeBuiltins: true,
      allowedTargets: ['sdk'],
      forbiddenTargets: ['axios'],
    });
    expect(pluginsZone.outboundEdges).toEqual([
      expect.objectContaining({ targetZoneId: 'sdk', legality: 'allowed', importCount: 1 }),
    ]);
  });

  // case: S-475.4
  it('maps edge breaches, devkit:deps check violations, scoped ratchets, and arrow-chain circles', () => {
    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      ratchets: {
        'devkit:deps': {
          granularity: 'scoped',
          initialTotal: 1,
          ceilingTotal: 1,
          lockedAt: '2026-12-29T00:00:00.000Z',
          entries: { 'core/a/src/bad.ts': 1 },
        },
      },
    };

    const payload: DevkitDepsPayload = {
      categories: {
        core: { label: 'Core Foundation' },
        plugins: { label: 'Feature Plugins', isolatePeers: true },
      },
      packages: [
        { name: '@acme/core-a', category: 'core', dir: 'core/a' },
        { name: '@acme/plug-1', category: 'plugins', dir: 'plugins/p1' },
        { name: '@acme/plug-2', category: 'plugins', dir: 'plugins/p2' },
      ],
      edges: [
        { from: '@acme/core-a', to: '@acme/plug-1', violation: true, file: 'core/a/src/bad.ts' },
      ],
      circles: {
        'plugins/p1': [{ check: 'circular', message: 'Circular dependency: @acme/plug-1 -> @acme/plug-2 -> @acme/plug-1' }],
      },
    };

    const checkViolations: StandardViolationItem[] = [
      {
        key: 'v-peer',
        kind: 'dependency',
        path: 'plugins/p1/package.json',
        workspace: '@acme/plug-1',
        dependency: '@acme/plug-2',
        underCeiling: false,
        message: 'isolate_peers forbids peer dependency "@acme/plug-2"',
      },
      {
        key: 'v-node',
        kind: 'file',
        path: 'plugins/p1/ui.tsx',
        workspace: '@acme/plug-1',
        dependency: 'node:fs',
        underCeiling: false,
        message: 'Forbidden runtime import "node:fs"',
      },
    ];

    const built = buildArchitectureFromDevkitGraph(payload, [], policy, checkViolations)!;
    expect(built.cycles).toEqual([{ packages: ['@acme/plug-1', '@acme/plug-2'], status: 'breached' }]);
    expect(built.breaches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'zone-boundary', file: 'core/a/src/bad.ts', status: 'under-ceiling' }),
        expect.objectContaining({ kind: 'sibling-isolation', fromPackage: '@acme/plug-1', toPackage: '@acme/plug-2', status: 'breached' }),
        expect.objectContaining({ kind: 'runtime-boundary', toZoneId: 'node-runtime', specifier: 'node:fs', status: 'breached' }),
      ]),
    );
    expect(built.zones.find((z) => z.id === 'core')!.outboundEdges[0]?.legality).toBe('under-ceiling');
    expect(built.zones.find((z) => z.id === 'plugins')!.siblingBreachCount).toBe(1);
  });
});
