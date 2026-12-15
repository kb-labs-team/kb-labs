import { beforeEach, describe, expect, it } from 'vitest';
import { mcpGroup } from '../commands/system/groups.js';
import { workflowGroup } from '../commands/system/workflow.js';
import { runWithPlatformComponentContext, TrieBackedRegistry } from './service.js';

describe('platform component command visibility', () => {
  let registry: TrieBackedRegistry;

  beforeEach(() => {
    registry = new TrieBackedRegistry();
    registry.registerGroup(mcpGroup);
    registry.registerGroup(workflowGroup);
  });

  it('keeps both command groups visible in a development workspace and restores them after selection changes', () => {
    expect(registry.resolve(['mcp', 'config']).type).toBe('system-cmd');
    expect(registry.resolve(['workflow', 'runs', 'list']).type).toBe('system-cmd');

    registry.setPlatformComponents([]);
    registry.setPlatformComponents(undefined);

    expect(registry.resolve(['mcp', 'config']).type).toBe('system-cmd');
    expect(registry.resolve(['workflow', 'runs', 'list']).type).toBe('system-cmd');
  });

  // case: S-348.4
  it('hides unselected groups from route resolution, help, completion, and protected-scope discovery', () => {
    registry.setPlatformComponents([]);

    expect(registry.resolve(['mcp', 'config']).type).toBe('not-found');
    expect(registry.resolve(['workflow', 'runs', 'list']).type).toBe('not-found');
    expect(registry.listSystemTopLevel().map(({ name }) => name)).not.toEqual(expect.arrayContaining(['mcp', 'workflow']));
    expect(registry.complete([])).not.toEqual(expect.arrayContaining(['mcp', 'workflow']));
    expect(registry.complete(['mcp', ''])).toEqual([]);
    expect(registry.complete(['workflow', ''])).toEqual([]);
    expect(registry.listProtectionCommands().map(({ path }) => path[0])).not.toEqual(expect.arrayContaining(['mcp', 'workflow']));
  });

  // case: S-348.4
  it('applies the same visibility to direct invocations and does not fall through to a plugin route', () => {
    registry.registerManifest({
      manifest: {
        manifestVersion: '1.0',
        segments: ['mcp', 'extension'],
        id: 'extension',
        group: 'mcp',
        describe: 'Plugin command under MCP',
        loader: async () => ({ run: async () => 0 }),
      },
      available: true,
      source: 'workspace',
      packageName: '@kb-labs/test-plugin',
      shadowed: false,
    });

    expect(registry.resolve(['mcp', 'extension']).type).toBe('command');
    registry.setPlatformComponents([]);
    expect(registry.resolve(['mcp', 'extension']).type).toBe('not-found');
    expect(registry.listCommands().map(({ manifest }) => manifest.segments[0])).not.toContain('mcp');
    expect(registry.listCommandsUnder(['mcp'])).toEqual([]);
    expect(registry.getCommandAt(['mcp', 'extension'])).toBeNull();
  });

  // case: S-348.4
  it('shows only the selected group and returns to unrestricted visibility on reset', () => {
    registry.setPlatformComponents(['workflow']);
    expect(registry.resolve(['workflow', 'runs', 'list']).type).toBe('system-cmd');
    expect(registry.resolve(['mcp', 'config']).type).toBe('not-found');
    expect(registry.listSystemTopLevel().map(({ name }) => name)).toContain('workflow');
    expect(registry.listSystemTopLevel().map(({ name }) => name)).not.toContain('mcp');

    registry.setPlatformComponents(undefined);
    expect(registry.resolve(['mcp', 'config']).type).toBe('system-cmd');
  });

  it('isolates overlapping invocation contexts while leaving the workspace unrestricted outside them', async () => {
    let signalFirstReady!: () => void;
    let signalSecondReady!: () => void;
    const firstReady = new Promise<void>((resolve) => { signalFirstReady = resolve; });
    const secondReady = new Promise<void>((resolve) => { signalSecondReady = resolve; });

    const cliOnlyInvocation = runWithPlatformComponentContext(async () => {
      registry.setPlatformComponents([]);
      signalFirstReady();
      await secondReady;
      expect(registry.resolve(['mcp', 'config']).type).toBe('not-found');
      expect(registry.resolve(['workflow', 'runs', 'list']).type).toBe('not-found');
    });
    const workflowInvocation = runWithPlatformComponentContext(async () => {
      await firstReady;
      registry.setPlatformComponents(['workflow']);
      signalSecondReady();
      await Promise.resolve();
      expect(registry.resolve(['workflow', 'runs', 'list']).type).toBe('system-cmd');
      expect(registry.resolve(['mcp', 'config']).type).toBe('not-found');
    });

    await Promise.all([cliOnlyInvocation, workflowInvocation]);
    expect(registry.resolve(['mcp', 'config']).type).toBe('system-cmd');
    expect(registry.resolve(['workflow', 'runs', 'list']).type).toBe('system-cmd');
  });
});
