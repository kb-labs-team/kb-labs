import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ILLM } from '@kb-labs/sdk';
import { DEFAULT_FEATURE_FLAGS } from '../../src/contracts/index.js';
import { ContextMetaImpl } from '../../src/core/core/run-context.js';
import { LoopContextImpl } from '../../src/core/core/loop-context.js';
import { ToolExecutor } from '../../src/core/core/tool-executor.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import { MiddlewarePipeline } from '../../src/core/middleware/pipeline.js';
import { ToolManager } from '../../src/core/tools/tool-manager.js';
import type { RunContext } from '../../src/sdk/index.js';

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function setup() {
  const controller = new AbortController();
  const run: RunContext = {
    task: 'ordered execution', tier: 'medium', messages: [], tools: [],
    iteration: 1, maxIterations: 4, aborted: false, abortSignal: controller.signal,
    requestId: 'request', meta: new ContextMetaImpl(), eventBus: createEventBus(), debug: false,
  };
  const dir = mkdtempSync(join(tmpdir(), 'ordered-dispatch-'));
  directories.push(dir);
  const file = join(dir, 'content.txt');
  writeFileSync(file, 'old');
  const events: string[] = [];
  const manager = new ToolManager();
  manager.register({
    id: 'test', namespace: 'test', version: '1.0.0', priority: 1, conflictPolicy: 'error',
    tools: ['read', 'write', 'unknown_effect', 'approval', 'cancel'].map(name => ({
      definition: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } },
      readOnly: name === 'read',
      concurrencySafe: name === 'read' || name === 'unknown_effect',
      async execute(input) {
        const label = String(input.label ?? name);
        events.push('start:' + label);
        if (name === 'read') {
          const value = readFileSync(file, 'utf8');
          await new Promise(resolve => setTimeout(resolve, input.slow ? 20 : 1));
          events.push('end:' + label);
          return { success: true, output: value };
        }
        if (name === 'write') { writeFileSync(file, 'new'); }
        if (name === 'cancel') { controller.abort(); }
        events.push('end:' + label);
        return { success: true, output: name };
      },
    })),
  });
  const messages: ConstructorParameters<typeof LoopContextImpl>[1] = [];
  const llm: ILLM = {
    async complete() { throw new Error('Unexpected completion'); },
    async *stream() { throw new Error('Unexpected stream'); },
  };
  const loop = new LoopContextImpl(run, messages, llm,
    new MiddlewarePipeline([], { featureFlags: DEFAULT_FEATURE_FLAGS }),
    new ToolExecutor(manager, [], []), () => {}, async () => null);
  return { loop, events, messages };
}

describe('ordered tool dispatch', () => {
  // case: S-473.1
  it('overlaps adjacent reads while preserving mutation and unknown-effect barriers', async () => {
    const { loop, events, messages } = setup();
    const outputs = await loop.executeTools([
      { id: 'a', name: 'read', input: { label: 'a', slow: true } },
      { id: 'b', name: 'read', input: { label: 'b' } },
      { id: 'w', name: 'write', input: {} },
      { id: 'c', name: 'read', input: { label: 'c', slow: true } },
      { id: 'd', name: 'read', input: { label: 'd' } },
      { id: 'u', name: 'unknown_effect', input: {} },
      { id: 'e', name: 'read', input: { label: 'e' } },
      { id: 'p', name: 'approval', input: {} },
      { id: 'f', name: 'read', input: { label: 'f' } },
    ]);
    expect(outputs.map(o => o.toolCallId)).toEqual(['a', 'b', 'w', 'c', 'd', 'u', 'e', 'p', 'f']);
    expect(outputs.map(o => o.output)).toEqual(['old', 'old', 'write', 'new', 'new', 'unknown_effect', 'new', 'approval', 'new']);
    expect(messages.map(m => m.toolCallId)).toEqual(outputs.map(o => o.toolCallId));
    expect(events.indexOf('start:b')).toBeLessThan(events.indexOf('end:a'));
    expect(events.indexOf('start:write')).toBeGreaterThan(events.indexOf('end:a'));
    expect(events.indexOf('start:c')).toBeGreaterThan(events.indexOf('end:write'));
    expect(events.indexOf('start:d')).toBeLessThan(events.indexOf('end:c'));
    expect(events.indexOf('start:unknown_effect')).toBeGreaterThan(events.indexOf('end:c'));
    expect(events.indexOf('start:e')).toBeGreaterThan(events.indexOf('end:unknown_effect'));
    expect(events.indexOf('start:approval')).toBeGreaterThan(events.indexOf('end:e'));
    expect(events.indexOf('start:f')).toBeGreaterThan(events.indexOf('end:approval'));
  });

  // case: S-473.3
  it('does not dispatch later effects after cancellation', async () => {
    const { loop, events } = setup();
    const outputs = await loop.executeTools([
      { id: 'cancel', name: 'cancel', input: {} },
      { id: 'write', name: 'write', input: {} },
      { id: 'read', name: 'read', input: {} },
    ]);
    expect(events).toEqual(['start:cancel', 'end:cancel']);
    expect(outputs.map(o => o.toolCallId)).toEqual(['cancel', 'write', 'read']);
    expect(outputs.slice(1).every(o => !o.success)).toBe(true);
  });
});
