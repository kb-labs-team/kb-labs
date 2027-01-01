import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { registerBuiltinSystemCommands, registry } from '@kb-labs/cli-commands';
import { resolveExplicitProjectId, resolveProjectScope } from '../command-scope';
import type { RegisteredCommand } from '@kb-labs/cli-commands';

describe('bootstrap command scope resolution', () => {
  // case: S-346.1
  it('lets platform-root adapter scaffolding run without a registered project context', () => {
    registerBuiltinSystemCommands();
    const route = registry.resolve(['scaffold', 'run']);

    expect(route.type).toBe('system-cmd');
    if (route.type !== 'system-cmd') {throw new Error('scaffold run is not a system command');}
    expect(route.cmd.scope).toBe('platform');
    expect(resolveProjectScope(route, {}, ['scaffold', 'run', 'adapter', 'demo-adapter'])).toBe('platform');
  });

  it('resolves the current-project lookup before initializing platform adapters', () => {
    registerBuiltinSystemCommands();
    const route = registry.resolve(['project', 'show']);

    expect(route.type).toBe('system-cmd');
    if (route.type !== 'system-cmd') {throw new Error('project show is not a system command');}
    expect(resolveProjectScope(route, {}, ['project', 'show'])).toBe('required');

    const explicit = registry.resolve(['project', 'show', 'project-id']);
    expect(explicit.type).toBe('system-cmd');
    if (explicit.type !== 'system-cmd') {throw new Error('project show with an ID is not a system command');}
    expect(explicit.rest).toEqual(['project-id']);
    expect(resolveProjectScope(explicit, {}, ['project', 'show', 'project-id'])).toBe('platform');
  });

  // case: S-124.10
  it('uses each registered system command declaration and keeps plugins project-scoped', () => {
    registerBuiltinSystemCommands();
    const commands = registry.listSystemCommands();

    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) {
      expect(resolveProjectScope({ type: 'system-cmd', cmd: command, rest: [] }, {}, [])).toBe(
        command.scope === 'platform' ? 'platform' : 'required',
      );
    }
    const pluginCommand = {
      manifest: { schema: 'kb.adapter/1', manifestVersion: '1.0' as const, segments: ['demo'], id: 'demo', group: 'demo', describe: 'demo' },
      available: true,
      source: 'workspace' as const,
      shadowed: false,
    };
    expect(resolveProjectScope({ type: 'command', command: pluginCommand, rest: [] }, {}, ['demo'])).toBe('required');
    const marketplaceCommand = {
      ...pluginCommand,
      manifest: {
        ...pluginCommand.manifest,
        flags: [{ name: 'scope', type: 'string' as const, choices: ['platform', 'project'] }, { name: 'region', type: 'string' as const, choices: ['platform', 'project'] }],
      },
    } as RegisteredCommand;
    expect(resolveProjectScope({ type: 'command', command: marketplaceCommand, rest: [] }, {}, ['marketplace', 'install'], { scope: 'platform' })).toBe('platform');
    expect(resolveProjectScope({ type: 'command', command: marketplaceCommand, rest: [] }, {}, ['marketplace', 'install'], { scope: 'project' })).toBe('required');
    expect(resolveProjectScope({ type: 'command', command: marketplaceCommand, rest: [] }, {}, ['marketplace', 'install'], { region: 'platform' })).toBe('required');
    expect(resolveProjectScope({ type: 'not-found', input: [], suggestions: [] }, { help: true }, [])).toBe('platform');
    expect(resolveProjectScope({ type: 'not-found', input: [], suggestions: [] }, { help: true }, [], {}, true)).toBe('required');
    expect(resolveProjectScope({ type: 'not-found', input: [], suggestions: [] }, { version: true }, [])).toBe('platform');
    expect(resolveProjectScope({ type: 'not-found', input: [], suggestions: [] }, { version: true }, [], {}, true)).toBe('platform');
    expect(resolveProjectScope({ type: 'not-found', input: ['missing'], suggestions: [] }, {}, ['missing'])).toBe('platform');
    expect(resolveProjectScope(
      { type: 'not-found', input: ['commit'], suggestions: [] },
      { help: true },
      ['commit'],
      {},
      true,
    )).toBe('required');
    expect(resolveProjectScope(
      { type: 'not-found', input: ['missing'], suggestions: [] },
      {},
      ['missing'],
      {},
      false,
    )).toBe('platform');
    expect(resolveProjectScope(
      { type: 'ambiguous', input: ['ops'], candidates: ['docs', 'logs'] },
      { help: true },
      ['ops'],
      {},
      true,
    )).toBe('required');
    expect(resolveProjectScope(
      { type: 'ambiguous', input: ['ops'], candidates: ['docs', 'logs'] },
      { help: true },
      ['ops'],
      {},
      false,
    )).toBe('platform');
  });

  it('lets only registered platform/project scope selectors override project context', () => {
    registerBuiltinSystemCommands();
    for (const command of registry.listSystemCommands()) {
      const route = { type: 'system-cmd' as const, cmd: command, rest: [] };
      const scopeDefinition = command.flags?.find((flag) => flag.name === 'scope');
      if (scopeDefinition?.choices?.includes('platform') && scopeDefinition.choices.includes('project')) {
        expect(resolveProjectScope(route, {}, [], { scope: 'platform' })).toBe('platform');
        expect(resolveProjectScope(route, {}, [], { scope: 'project' })).toBe('required');
      }
      if (command.scope === 'platform') {
        expect(resolveProjectScope(route, {}, [])).toBe('platform');
      }
    }
  });

  it('keeps command-name policy out of bootstrap scope resolution', async () => {
    const source = await readFile(new URL('../bootstrap.ts', import.meta.url), 'utf8');
    const resolver = await readFile(new URL('../command-scope.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('usesPlatformScope');
    expect(source).toContain('resolveProjectScope');
    expect(resolver).not.toMatch(/cmdPath\[[^\]]+\]\s*===/);
    expect(resolver).not.toMatch(/(?:cmdPath\.(?:includes|some)|isPlatformAuthExempt)\([^)]*["'][^"']+["']/);
  });

  // case: S-433.4
  it('resolves explicit project IDs only for system commands declaring project-id', () => {
    registerBuiltinSystemCommands();
    const grantRoute = registry.resolve(['marketplace', 'trust', 'grant']);
    const revokeRoute = registry.resolve(['marketplace', 'trust', 'revoke']);
    const installRoute = registry.resolve(['marketplace', 'install']);

    expect(resolveExplicitProjectId(grantRoute, { scope: 'project', 'project-id': 'prj_flag' }, { KB_PROJECT_ID: 'prj_env' }))
      .toBe('prj_flag');
    expect(resolveExplicitProjectId(grantRoute, { scope: 'project' }, { KB_PROJECT_ID: 'prj_env' }))
      .toBe('prj_env');
    expect(resolveExplicitProjectId(grantRoute, {}, { KB_PROJECT_ID: 'prj_env' }))
      .toBeUndefined();
    expect(resolveExplicitProjectId(grantRoute, { scope: 'platform' }, { KB_PROJECT_ID: 'prj_env' }))
      .toBeUndefined();
    expect(resolveExplicitProjectId(revokeRoute, { scope: 'project' }, { KB_PROJECT_ID: 'prj_env' }))
      .toBe('prj_env');
    expect(resolveExplicitProjectId(installRoute, { scope: 'project', 'project-id': 'prj_flag' }, { KB_PROJECT_ID: 'prj_env' }))
      .toBeUndefined();
  });
});
