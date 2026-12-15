import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityHost, ActivityService, bindPluginActivity, issueActivityScope, type ActivityContext } from '@kb-labs/core-platform';
import { InMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { authorizeTool, type ToolAuthorityRequest } from '../../src/core/tools/tool-authority.js';
import { createToolConfirmation } from '../../src/core/tools/tool-policy-runtime.js';
import { createCoreToolPack } from '../../src/core/tools/core-tool-pack.js';
import { PLAN_READ_ONLY_TOOL_NAMES } from '../../src/tools/config.js';

const write: ToolAuthorityRequest = {
  name: 'fs_write', readOnly: false, capability: 'filesystem', input: { path: 'file.txt' },
};
describe('tool authority', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  // case: S-369.1
  it('requires an explicit mode change for writes under Ask', async () => {
    expect((await authorizeTool({ ...write, readOnly: true }, 'ask')).allowed).toBe(true);
    expect((await authorizeTool(write, 'ask')).allowed).toBe(false);
    expect((await authorizeTool(write, 'auto')).allowed).toBe(true);
    expect((await authorizeTool(write, 'full')).allowed).toBe(true);
  });

  // case: S-369.1
  it('permits session-scoped planning under Ask while retaining hard denials', async () => {
    for (const name of ['plan_write', 'plan_validate']) {
      const request = { ...write, name, capability: 'planning', withinGrantedScope: true };
      expect((await authorizeTool(request, 'ask')).allowed).toBe(true);
      expect((await authorizeTool({ ...request, hardDenied: true }, 'ask')).allowed).toBe(false);
    }
    expect((await authorizeTool({ ...write, name: 'other', capability: 'planning' }, 'ask')).allowed).toBe(false);
  });

  // case: S-369.1
  it('removes discretionary prompts only inside a granted scope in Full', async () => {
    const classify = vi.fn(async () => ({ risk: 'high' as const, tokens: 2 }));
    const confirm = vi.fn(async () => false);
    const scoped = { ...write, name: 'memory_correction', capability: 'memory', withinGrantedScope: true };
    expect((await authorizeTool(scoped, 'auto', { classify, confirm })).allowed).toBe(false);
    expect((await authorizeTool(scoped, 'full', { classify, confirm })).allowed).toBe(true);
    expect((await authorizeTool({ ...scoped, hardDenied: true }, 'full', { classify, confirm })).allowed).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  // case: S-369.2
  it('never lets a classifier or confirmation override a hard denial', async () => {
    const classify = vi.fn(async () => ({ risk: 'low' as const, tokens: 1 }));
    const confirm = vi.fn(async () => true);
    for (const mode of ['ask', 'auto', 'full'] as const) {
      expect((await authorizeTool({ ...write, hardDenied: true }, mode, { classify, confirm })).allowed).toBe(false);
    }
    expect(classify).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  // case: S-369.2
  it('does not mark persistent memory mutations as read-only', async () => {
    const names = ['memory_get', 'memory_preference', 'memory_constraint', 'memory_finding', 'memory_blocker'];
    const pack = createCoreToolPack({
      getDefinitions: () => names.map(name => ({ type: 'function', function: { name, description: '', parameters: {} } })),
      getToolNames: () => names,
      execute: async () => ({ success: true, output: '' }),
    });
    for (const tool of pack.tools) {
      const name = tool.definition.function.name;
      expect(tool.readOnly).toBe(name === 'memory_get');
      expect((await authorizeTool({ name, capability: 'memory', readOnly: tool.readOnly === true, input: {} }, 'ask')).allowed)
        .toBe(name === 'memory_get');
      if (name !== 'memory_get') { expect(PLAN_READ_ONLY_TOOL_NAMES.has(name)).toBe(false); }
    }
  });

  // case: S-369.3
  it('records assessment usage and requires confirmation for uncertain operations', async () => {
    const classify = vi.fn(async () => ({ risk: 'uncertain' as const, tokens: 12 }));
    const confirm = vi.fn(async () => false);
    const result = await authorizeTool({ ...write, name: 'other', capability: 'unknown' }, 'auto', { classify, confirm });
    expect(result).toMatchObject({ allowed: false, assessment: { risk: 'uncertain', tokens: 12 } });
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  // case: S-369.4
  it('fails closed when assessment is invalid or confirmation is unavailable', async () => {
    const request = { ...write, name: 'other', capability: 'unknown' };
    expect((await authorizeTool(request, 'auto', { classify: async () => null })).allowed).toBe(false);
    expect((await authorizeTool(request, 'auto', {
      classify: async () => ({ risk: 'uncertain', tokens: 0 }),
      confirm: async () => { throw new Error('expired'); },
    })).allowed).toBe(false);
  });

  // case: S-369.3
  // case: S-369.4
  it.each(['approve', 'decline', 'expire'] as const)('executes only after a live human approval (%s)', async decision => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const docs = new InMemoryDocumentDatabase();
    const host = new ActivityHost(docs);
    const scope = issueActivityScope({ tenantId: 'tenant', projectId: 'project', pluginId: 'agents',
      permissions: ['activity.read', 'activity.publish', 'activity.update'] });
    const activity = bindPluginActivity(host, scope);
    const root = await activity.create({ title: 'Run', requestKey: 'root' });
    const service = new ActivityService(docs);
    const human: ActivityContext = { tenantId: 'tenant', projectId: 'project', actorId: 'user', actorType: 'human',
      permissions: ['activity.read', 'activity.answer'] };
    const open = activity.openInteraction.bind(activity);
    vi.spyOn(activity, 'openInteraction').mockImplementation(async input => {
      const request = await open(input);
      if (decision === 'expire') {
        now += 61_000;
        await expect(service.execute(human, 'activity.interaction.answer', {
          id: request.id, expectedVersion: 1, answer: 'approve', requestKey: 'late',
        })).rejects.toMatchObject({ code: 'EXPIRED' });
      } else {
        await service.execute(human, 'activity.interaction.answer', {
          id: request.id, expectedVersion: 1, answer: decision, requestKey: 'answer',
        });
      }
      return request;
    });
    const execute = vi.fn();
    const result = await authorizeTool({ name: 'opaque', capability: 'general', readOnly: false, input: { value: 'private' } }, 'auto', {
      classify: async () => ({ risk: 'uncertain', tokens: 4 }),
      confirm: createToolConfirmation(activity, async () => root.id, { projectId: 'project', runId: 'run' }),
    });
    if (result.allowed) { execute(); }
    expect(execute).toHaveBeenCalledTimes(decision === 'approve' ? 1 : 0);
    expect(result.allowed).toBe(decision === 'approve');
  });
});
