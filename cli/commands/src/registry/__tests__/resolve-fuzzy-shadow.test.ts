import { describe, expect, it } from 'vitest';
import type { Command as SystemCommand } from '@kb-labs/shared-command-kit';
import { TrieBackedRegistry } from '../service.js';

function makeStatusCommand(describeText: string): SystemCommand {
  return {
    name: 'status',
    scope: 'platform',
    jsonTest: { noSafeValidPath: 'Synthetic registry test command.' },
    describe: describeText,
    run: async () => 0,
  };
}

describe('TrieBackedRegistry exact plugin match over fuzzy system ambiguity', () => {
  it('resolves exact plugin commands even when fuzzy system lookup is ambiguous', () => {
    const registry = new TrieBackedRegistry();

    registry.registerGroup({
      name: 'docs',
      describe: 'Documentation commands',
      commands: [makeStatusCommand('Docs status')],
    });
    registry.registerGroup({
      name: 'logs',
      describe: 'Logs commands',
      commands: [makeStatusCommand('Logs status')],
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
    expect(unknownTypo.type).toBe('not-found');
    if (unknownTypo.type === 'not-found') {
      expect(unknownTypo.suggestions).toEqual(expect.arrayContaining(['docs status', 'logs status']));
    }
  });

  // case: S-043.3, S-047.3
  it('returns not-found with fuzzy suggestions instead of ambiguous when an uninstalled command like ops is missing', () => {
    const registry = new TrieBackedRegistry();

    registry.registerGroup({
      name: 'docs',
      describe: 'Documentation commands',
      commands: [makeStatusCommand('Docs status')],
    });
    registry.registerGroup({
      name: 'logs',
      describe: 'Logs commands',
      commands: [makeStatusCommand('Logs status')],
    });

    const missingOps = registry.resolve(['ops']);
    expect(missingOps.type).toBe('not-found');
    if (missingOps.type === 'not-found') {
      expect(missingOps.suggestions).toEqual(expect.arrayContaining(['docs', 'logs']));
    }

    const missingOpsStatus = registry.resolve(['ops', 'status']);
    expect(missingOpsStatus.type).toBe('not-found');
    if (missingOpsStatus.type === 'not-found') {
      expect(missingOpsStatus.suggestions).toEqual(expect.arrayContaining(['docs status', 'logs status']));
    }
  });

  it('returns not-found instead of fuzzy system ambiguity for unknown subcommands under an exact plugin namespace', () => {
    const registry = new TrieBackedRegistry();

    registry.registerGroup({
      name: 'docs',
      describe: 'Documentation commands',
      commands: [makeStatusCommand('Docs status')],
    });
    registry.registerGroup({
      name: 'logs',
      describe: 'Logs commands',
      commands: [makeStatusCommand('Logs status')],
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
    registry.registerManifest({
      manifest: {
        manifestVersion: '1.0',
        segments: ['ops', 'container', 'list'],
        id: 'ops:container:list',
        group: 'ops',
        describe: 'Ops container list',
        loader: async () => ({ run: async () => 0 }),
      },
      available: true,
      source: 'workspace',
      packageName: '@kb-labs/ops',
      shadowed: false,
    });

    const unknownStatus = registry.resolve(['ops', 'status__unknown__']);
    expect(unknownStatus.type).toBe('not-found');

    const unknownNested = registry.resolve(['ops', 'container', 'list__unknown__']);
    expect(unknownNested.type).toBe('not-found');

    const unknownTypo = registry.resolve(['oxs', 'status']);
    expect(unknownTypo.type).toBe('not-found');
    if (unknownTypo.type === 'not-found') {
      expect(unknownTypo.suggestions).toEqual(expect.arrayContaining(['docs status', 'logs status']));
    }
  });

  it('returns not-found with suggestions when both system and plugin fuzzy lookups match multiple siblings', () => {
    const registry = new TrieBackedRegistry();

    registry.registerGroup({
      name: 'docs',
      describe: 'Documentation commands',
      commands: [makeStatusCommand('Docs status')],
    });
    registry.registerGroup({
      name: 'logs',
      describe: 'Logs commands',
      commands: [makeStatusCommand('Logs status')],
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
    expect(res.type).toBe('not-found');
    if (res.type === 'not-found') {
      expect(res.suggestions).toEqual(expect.arrayContaining(['docs status', 'logs status']));
    }
  });
});
