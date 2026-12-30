import { describe, expect, it } from 'vitest';
import { DEFAULT_QUALITY_POLICY, type DiffGuardRule, type QualityPolicy } from '../../src/contracts/index.js';
import {
  detectPackageCycles,
  evaluateBuiltinArchitecture,
  evaluateDiffGuardsOnAddedLines,
  type DiscoveredPackageInfo,
  type ScannedImportSourceFile,
} from '../../src/core/index.js';

const AS_ANY_EXPR = ['as', 'any'].join(' ');

describe('core/architecture-evaluator — Tarjan cycle detection, zone boundaries, and diff guards', () => {
  // case: S-475.3
  it('detects multi-package strongly connected cycles while ignoring acyclic DAGs and self-edges', () => {
    expect(detectPackageCycles(new Map())).toEqual([]);

    const dag = new Map<string, Set<string>>([
      ['@acme/app', new Set(['@acme/sdk', '@acme/core'])],
      ['@acme/sdk', new Set(['@acme/core'])],
      ['@acme/core', new Set(['@acme/core'])],
    ]);
    expect(detectPackageCycles(dag)).toEqual([]);

    const cyclic = new Map<string, Set<string>>([
      ['@acme/b', new Set(['@acme/c'])],
      ['@acme/a', new Set(['@acme/b'])],
      ['@acme/c', new Set(['@acme/a'])],
      ['@acme/x', new Set(['@acme/y'])],
      ['@acme/y', new Set(['@acme/x'])],
    ]);
    expect(detectPackageCycles(cyclic)).toEqual([
      ['@acme/a', '@acme/b', '@acme/c'],
      ['@acme/x', '@acme/y'],
    ]);
  });

  // case: S-475.4
  it('enforces allowOnly, forbid, isolateSiblings, forbidNodeBuiltins, and scoped ceiling allowances', () => {
    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      zones: [
        { id: 'core', label: 'Core', globs: ['packages/core/**'], layer: 0, allowOnly: [] },
        { id: 'plugins', label: 'Plugins', globs: ['plugins/**'], layer: 1, allowOnly: ['core'], forbid: ['legacy-vendor/**'], isolateSiblings: true },
        { id: 'ui', label: 'UI', globs: ['apps/ui/**'], layer: 2, allowOnly: ['core'], forbidNodeBuiltins: true },
      ],
      ratchets: {
        'arch:zone-boundaries': {
          granularity: 'scoped',
          initialTotal: 1,
          ceilingTotal: 1,
          lockedAt: '2026-12-29T00:00:00.000Z',
          entries: { 'packages/core/src/legacy.ts': 1 },
        },
      },
    };

    const packages: DiscoveredPackageInfo[] = [
      { name: '@acme/core', dir: 'packages/core', kind: 'npm' },
      { name: '@acme/plugin-a', dir: 'plugins/a', kind: 'npm' },
      { name: '@acme/plugin-b', dir: 'plugins/b', kind: 'npm' },
      { name: '@acme/ui', dir: 'apps/ui', kind: 'npm' },
    ];

    const files: ScannedImportSourceFile[] = [
      {
        path: 'packages/core/src/legacy.ts',
        language: 'TypeScript',
        role: 'prod',
        zoneId: 'core',
        zoneLabel: 'Core',
        packageName: '@acme/core',
        prodLines: 15,
        testLines: 0,
        imports: [{ specifier: '@acme/ui', line: 1 }],
      },
      {
        path: 'plugins/a/src/index.ts',
        language: 'TypeScript',
        role: 'prod',
        zoneId: 'plugins',
        zoneLabel: 'Plugins',
        packageName: '@acme/plugin-a',
        prodLines: 20,
        testLines: 0,
        imports: [
          { specifier: '@acme/core', line: 1 },
          { specifier: '@acme/plugin-b', line: 2 },
          { specifier: 'legacy-vendor/client', line: 3 },
        ],
      },
      {
        path: 'apps/ui/src/view.tsx',
        language: 'TypeScript',
        role: 'prod',
        zoneId: 'ui',
        zoneLabel: 'UI',
        packageName: '@acme/ui',
        prodLines: 18,
        testLines: 0,
        imports: [
          { specifier: 'node:fs', line: 1 },
          { specifier: '@acme/core', line: 2 },
        ],
      },
    ];

    const res = evaluateBuiltinArchitecture(files, policy, packages);
    expect(res.cycles).toEqual([
      { packages: ['@acme/core', '@acme/ui'], status: 'breached' },
    ]);
    expect(res.breaches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'zone-boundary', file: 'packages/core/src/legacy.ts', status: 'under-ceiling' }),
        expect.objectContaining({ kind: 'sibling-isolation', file: 'plugins/a/src/index.ts', status: 'breached' }),
        expect.objectContaining({ kind: 'zone-boundary', specifier: 'legacy-vendor/client', status: 'breached' }),
        expect.objectContaining({ kind: 'runtime-boundary', specifier: 'node:fs', status: 'breached' }),
      ]),
    );

    const coreZone = res.zones.find((z) => z.id === 'core')!;
    expect(coreZone.outboundEdges[0]).toMatchObject({ targetZoneId: 'ui', legality: 'under-ceiling', ceilingCount: 1 });
    const pluginsZone = res.zones.find((z) => z.id === 'plugins')!;
    expect(pluginsZone.siblingBreachCount).toBe(1);
  });

  // case: S-475.3
  it('evaluates regex and substring diff guards on matching globs while skipping disabled or invalid guards', () => {
    const guards: DiffGuardRule[] = [
      ...DEFAULT_QUALITY_POLICY.diffGuards,
      { id: 'no-console', title: 'No console.log', glob: 'src/**/*.ts', pattern: 'console.log(', hint: 'Use logger', enabled: true },
      { id: 'disabled-rule', title: 'Disabled', glob: '**/*.ts', pattern: 'export', hint: 'noop', enabled: false },
      { id: 'broken-regex', title: 'Broken', glob: '**/*.ts', pattern: '([unclosed', isRegex: true, hint: 'noop', enabled: true },
    ];

    const hits = evaluateDiffGuardsOnAddedLines(
      'src/service.ts',
      [
        { line: 4, content: `const raw = input ${AS_ANY_EXPR};` },
        { line: 9, content: 'console.log("debug");' },
      ],
      guards,
    );
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({ code: 'QUALITY_DIFF_GUARD_NO_EXPLICIT_AS_ANY', line: 4 });
    expect(hits[1]).toMatchObject({ code: 'QUALITY_DIFF_GUARD_NO_CONSOLE', line: 9 });
    expect(evaluateDiffGuardsOnAddedLines('docs/guide.md', [{ line: 1, content: 'console.log(1)' }], guards)).toEqual([]);
  });
});
