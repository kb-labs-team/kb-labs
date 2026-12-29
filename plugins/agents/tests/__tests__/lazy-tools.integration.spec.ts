import { describe, expect, it } from 'vitest';
import type { ILLM } from '@kb-labs/sdk';
import { DEFAULT_FEATURE_FLAGS, type ToolPack } from '../../src/contracts/index.js';
import { ContextMetaImpl } from '../../src/core/core/run-context.js';
import { LoopContextImpl } from '../../src/core/core/loop-context.js';
import { ToolExecutor } from '../../src/core/core/tool-executor.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import { MiddlewarePipeline } from '../../src/core/middleware/pipeline.js';
import { ToolManager } from '../../src/core/tools/tool-manager.js';
import { RunToolLoading } from '../../src/core/core/run-tool-loading.js';
import type { RunContext } from '../../src/sdk/index.js';

function setup(allowed?: string[], denyWrites = false) {
  let writes = 0;
  const manager = new ToolManager({ authorize: async tool => ({ allowed: !(denyWrites && tool.shortName === 'fs_write'), reason: 'denied' }) });
  const pack: ToolPack = {
    id: 'test', namespace: 'test', version: '1.0.0', priority: 1, conflictPolicy: 'error',
    tools: ['fs_read', 'fs_write', 'shell_exec', 'report'].map(name => ({
      definition: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } },
      readOnly: name === 'fs_read',
      async execute() { if (name === 'fs_write') { writes++; } return { success: true, output: name }; },
    })),
  };
  manager.register(pack);
  if (allowed) { manager.applyAllowlist(allowed); }
  const loading = new RunToolLoading(manager);
  return { manager, loading, writes: () => writes };
}

describe('lazy tool requests', () => {
  // case: S-474.59
  // case: S-370.9
  it('advertises searched schemas on the next request and rejects same-response guesses', async () => {
    const { manager, loading, writes } = setup();
    const seen: string[][] = [];
    const run: RunContext = {
      task: 'write', tier: 'medium', messages: [], tools: [],
      iteration: 1, maxIterations: 4, aborted: false, abortSignal: new AbortController().signal,
      requestId: 'request', meta: new ContextMetaImpl(), eventBus: createEventBus(), debug: false,
    };
    const llm: ILLM = {
      async complete() { throw new Error('Unexpected completion'); },
      async *stream() { throw new Error('Unexpected stream'); },
      async chatWithTools(_messages, options) {
        seen.push(options.tools.map(tool => tool.name));
        return { content: '', model: 'scripted', toolCalls: [], usage: { promptTokens: 0, completionTokens: 0 } };
      },
    };
    const pipeline = new MiddlewarePipeline([], { featureFlags: DEFAULT_FEATURE_FLAGS });
    const ctx = new LoopContextImpl(run, [], llm, pipeline, new ToolExecutor(manager, [], []), () => {}, async () => null,
      undefined, undefined, undefined, undefined, loading);
    await ctx.callLLM();
    const discovery = loading.getTools().find(tool => tool.name === 'tool_search');
    expect(discovery?.description).toContain('Call visible tools directly');
    expect(discovery?.description).toContain('via');
    expect(seen[0]).toContain('tool_search');
    expect(seen[0]).not.toContain('fs_write');
    const outputs = await ctx.executeTools([
      { id: 'search', name: 'tool_search', input: { query: 'fs_write' } },
      { id: 'guess', name: 'fs_write', input: {} },
    ]);
    expect(outputs.find(output => output.toolCallId === 'guess')?.success).toBe(false);
    expect(writes()).toBe(0);
    await ctx.callLLM();
    expect(seen[1]).toContain('fs_write');
    expect((await ctx.executeTools([{ id: 'write', name: 'fs_write', input: {} }]))[0]?.success).toBe(true);
    expect(writes()).toBe(1);
    expect(seen.map(names => names.length)).toEqual([4, 5]);
  });

  // case: S-370.9
  it('still enforces authorization after a tool is activated', async () => {
    const { manager, loading, writes } = setup(undefined, true);
    await manager.execute('tool_search', { query: 'fs_write' });
    expect(loading.getTools().map(tool => tool.name)).toContain('fs_write');
    expect(await manager.execute('fs_write', {})).toMatchObject({ success: false, error: 'Tool policy: denied' });
    expect(writes()).toBe(0);
  });

  // case: S-370.10
  it('only exposes explicitly selected role tools on the first request', () => {
    const makeManager = () => {
      const manager = new ToolManager();
      manager.register({
        id: 'roles', namespace: 'roles', version: '1.0.0', priority: 1, conflictPolicy: 'error',
        tools: ['plan_write', 'plan_validate', 'ask_parent'].map(name => ({
          definition: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } },
          async execute() { return { success: true }; },
        })),
      });
      return manager;
    };
    const ordinary = new RunToolLoading(makeManager());
    expect(ordinary.getTools().map(tool => tool.name)).not.toContain('plan_write');
    const role = new RunToolLoading(makeManager(), ['plan_write', 'plan_validate', 'ask_parent']);
    expect(role.getTools().map(tool => tool.name)).toEqual(expect.arrayContaining(['plan_write', 'plan_validate', 'ask_parent']));
  });

  // case: S-370.10
  it('keeps activation independent across runs and respects filtered tools', async () => {
    const first = setup();
    const second = setup(['fs_read', 'report']);
    await first.manager.execute('tool_search', { query: 'fs_write' });
    expect(first.loading.getTools().map(tool => tool.name)).toContain('fs_write');
    expect(second.loading.getTools().map(tool => tool.name)).not.toContain('fs_write');
    await second.manager.execute('tool_search', { query: 'fs_write' });
    expect(second.loading.getTools().map(tool => tool.name)).not.toContain('fs_write');
  });
});

// case: S-474.59
it('distinguishes existing schemas from activation without granting execution', async () => {
  const {manager, loading, writes} = setup(undefined, true);
  const search = async (query: string) => JSON.parse(String((await manager.execute('tool_search', {query})).output));
  expect((await search('fs_read')).hint).toContain('already');
  expect((await search('fs_write')).hint).toBeUndefined();
  const active = loading.getTools();
  expect((await search('fs_write')).hint).toContain('already');
  expect(loading.getTools()).toEqual(active);
  expect((await manager.execute('fs_write', {})).success).toBe(false);
  expect(writes()).toBe(0);
});
