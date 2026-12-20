import { describe, expect, it } from 'vitest';
import { TrieBackedRegistry } from '../service.js';

describe('TrieBackedRegistry exact plugin match over fuzzy system ambiguity', () => {
  it('resolves exact plugin commands even when fuzzy system lookup is ambiguous', () => {
    const registry = new TrieBackedRegistry();

    registry.registerGroup({
      name: 'docs',
      describe: 'Documentation commands',
      commands: [{ name: 'status', describe: 'Docs status', handler: async () => 0 }],
    });
    registry.registerGroup({
      name: 'logs',
      describe: 'Logs commands',
      commands: [{ name: 'status', describe: 'Logs status', handler: async () => 0 }],
    });

    registry.registerManifest({
      manifest: {
        manifestVersion: '1.0',
        segments: ['ops', 'status'],
        id: 'ops:status',
        group: 'ops',
        describe: 'Ops status',
        loader: async () => ({ run: async () => 0 }),
      },
      available: true,
      source: 'workspace',
      packageName: '@kb-labs/ops',
      shadowed: false,
    });

    const exact = registry.resolve(['ops', 'status']);
    expect(exact.type).toBe('command');

    const group = registry.resolve(['ops']);
    expect(group.type).toBe('group');

    const unknownTypo = registry.resolve(['oxs', 'status']);
    expect(unknownTypo.type).toBe('ambiguous');
  });

  it('preserves system ambiguous matches when plugin lookup is also ambiguous', () => {
    const registry = new TrieBackedRegistry();

    registry.registerGroup({
      name: 'docs',
      describe: 'Documentation commands',
      commands: [{ name: 'status', describe: 'Docs status', handler: async () => 0 }],
    });
    registry.registerGroup({
      name: 'logs',
      describe: 'Logs commands',
      commands: [{ name: 'status', describe: 'Logs status', handler: async () => 0 }],
    });

    for (const name of ['alpha', 'aleta']) {
      registry.registerManifest({
        manifest: {
          manifestVersion: '1.0',
          segments: [name, 'status'],
          id: `${name}:status`,
          group: name,
          describe: `${name} status`,
          loader: async () => ({ run: async () => 0 }),
        },
        available: true,
        source: 'workspace',
        packageName: `@kb-labs/${name}`,
        shadowed: false,
      });
    }

    const res = registry.resolve(['oxs', 'status']);
    expect(res.type).toBe('ambiguous');
    if (res.type === 'ambiguous') {
      expect(res.candidates).toEqual(expect.arrayContaining(['docs status', 'logs status']));
    }
  });
});
