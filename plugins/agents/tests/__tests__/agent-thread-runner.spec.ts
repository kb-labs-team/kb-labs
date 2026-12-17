import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = vi.hoisted(() => ({
  calls: [] as Array<{ name: string; input: Record<string, unknown>; content?: string }>,
  requests: 0,
}));
vi.mock('@kb-labs/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual,
    useLLM: ({ tier }: { tier?: string }) => ({
      complete: async () => ({ content: '{"risk":"low"}', usage: { promptTokens: 1, completionTokens: 1 } }),
      chatWithTools: tier === 'small' ? undefined : async () => {
        script.requests += 1;
        const call = script.calls.shift();
        if (!call) { throw new Error('Unexpected model call'); }
        return { content: call.content ?? '', usage: { promptTokens: 1, completionTokens: 1 },
          toolCalls: [{ id: 'tool-' + script.calls.length, name: call.name, input: call.input }] };
      },
    }),
    useLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
    useAnalytics: () => undefined,
  };
});

import { readContextReport } from '../../src/core/planning/context-snapshot.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { SDKAgentRunner } from '../../src/core/core/runner.js';
import { createCoreToolPack } from '../../src/core/tools/core-tool-pack.js';
import { AgentSDK } from '../../src/sdk/index.js';
import { createToolRegistry } from '../../src/tools/index.js';
import { createProjectThreadService } from '../../src/tools/tools/threads/thread-service.js';

const roots: string[] = [];
afterEach(async () => {
  script.calls.length = 0;
  script.requests = 0;
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

describe('thread tools in an agent run', () => {
  // case: S-364.27
  it('carries a public update with a tool call without another model request', async () => {
    const root = await mkdtemp(join(tmpdir(), 'progress-runner-'));
    roots.push(root);
    const sessions = new SessionManager(root);
    const caller = await sessions.createSession({ mode: 'execute', task: 'Caller', agentId: 'agent' });
    const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir: root, sessionId: caller.id })));
    const run = async (content: string) => {
      script.requests = 0;
      script.calls.push(
        { name: 'tool_search', input: { query: 'threads' }, content },
        { name: 'report', input: { answer: 'Inspection completed', confidence: 1 } },
      );
      const events: Array<{ type: string; data: unknown }> = [];
      const result = await new SDKAgentRunner({
        workingDir: root, sessionId: caller.id, runId: 'run-progress', maxIterations: 8, temperature: 0,
        onEvent: event => { events.push(event); },
      }, sdk).execute('Inspect the available tools.');
      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(script.calls).toHaveLength(0);
      return { requests: script.requests, events };
    };
    const baseline = await run('');
    const updated = await run('<progress>Concrete update.</progress>');
    expect(updated.requests).toBe(baseline.requests);
    expect(updated.requests).toBe(2);
    expect(updated.events.some(event => event.type === 'llm:end' &&
      JSON.stringify(event.data).includes('<progress>Concrete update.</progress>'))).toBe(true);
    expect(updated.events.some(event => event.type === 'tool:end')).toBe(true);
  });

  // case: S-373.1
  // case: S-373.3
  // case: S-373.5
  it('uses the normal pack and respects Ask mode for sends', async () => {
    const root = await mkdtemp(join(tmpdir(), 'thread-runner-'));
    roots.push(root);
    const sessions = new SessionManager(root);
    const caller = await sessions.createSession({ mode: 'execute', task: 'Caller', agentId: 'agent' });
    const target = await sessions.createSession({ mode: 'execute', task: 'Neighbor', agentId: 'agent' });
    const dispatch = vi.fn(async () => ({ status: 'started' as const }));
    const threads = createProjectThreadService({ root, currentId: caller.id, dispatch });
    const registry = createToolRegistry({ workingDir: root, sessionId: caller.id, threads });
    const sdk = new AgentSDK().register(createCoreToolPack(registry));
    script.calls.push(
      { name: 'tool_search', input: { query: 'threads' } },
      { name: 'thread_info', input: { threadId: target.id } },
      { name: 'thread_send', input: { threadId: target.id, message: 'Review', idempotencyKey: 'key' } },
      { name: 'report', input: { answer: 'Inspection completed', confidence: 1 } },
    );
    const events: Array<{ type: string; data: unknown }> = [];
    const result = await new SDKAgentRunner({
      workingDir: root, sessionId: caller.id, runId: 'run-thread', maxIterations: 8, temperature: 0, toolPolicy: { mode: 'ask' },
      onEvent: event => { events.push(event); },
    }, sdk).execute('Inspect the neighboring thread.');
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    const report = await readContextReport(root, caller.id);
    expect(report.capturedAt).toBeTruthy();
    expect(report.timeline.length).toBeGreaterThan(0);
    expect(report.sources.some(source => source.kind === 'dynamic_tool_definition' && source.name === 'thread_info')).toBe(true);
    expect(events.some(event => event.type === 'tool:end' && JSON.stringify(event.data).includes(target.id))).toBe(true);
    expect(events.some(event => event.type === 'tool:end' && JSON.stringify(event.data).includes('Tool policy'))).toBe(true);
    expect(script.calls).toHaveLength(0);
  });
});
