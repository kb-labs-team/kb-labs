import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveContextSnapshot } from '../../src/core/planning/context-snapshot.js';
import { contextHandler } from '../../src/rest/handlers/session-context-handler.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { createToolRegistry } from '../../src/tools/index.js';
import { createCoreToolPack } from '../../src/core/tools/core-tool-pack.js';
import { createProjectThreadService } from '../../src/tools/tools/threads/thread-service.js';
import { serialize } from '@kb-labs/sdk/testing';

vi.mock('@kb-labs/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/sdk')>()),
  useLLM: () => ({
    complete: async () => ({
      content: 'Reviewed summary',
      usage: { promptTokens: 10, completionTokens: 5 },
    }),
  }),
}));

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'agent-threads-'));
  roots.push(root);
  const sessions = new SessionManager(root);
  const current = await sessions.createSession({ mode: 'execute', task: 'Caller', agentId: 'agent', name: 'Caller' });
  const target = await sessions.createSession({ mode: 'execute', task: 'Neighbor', agentId: 'agent', name: 'Neighbor' });
  await sessions.createUserTurn(target.id, 'Review this code', 'run-target');
  const dispatch = vi.fn(async () => ({ status: 'started' as const }));
  const threads = createProjectThreadService({ root, currentId: current.id, dispatch });
  const registry = createToolRegistry({ workingDir: root, sessionId: current.id, threads });
  return { root, sessions, current, target, dispatch, registry };
}

describe('project thread tools', () => {
  // case: S-373.7
  it('serializes the complete model tool definitions with shared thread fields', async () => {
    const { registry } = await fixture();
    const definitions = registry.getDefinitions();
    expect(definitions.map(tool => tool.function.name)).toContain('thread_info');
    expect(serialize({ tools: definitions })).toEqual(JSON.parse(JSON.stringify({ tools: definitions })));
  });

  // case: S-373.1
  // case: S-373.2
  it('exposes normal inspection tools without running a target', async () => {
    const { registry, current, target, dispatch } = await fixture();
    const pack = createCoreToolPack(registry);
    expect(pack.tools.map(tool => tool.definition.function.name)).toEqual(expect.arrayContaining([
      'thread_list', 'thread_info', 'thread_read', 'thread_send', 'thread_compact',
    ]));
    expect((await registry.execute('thread_list', { name: 'Neighbor' })).output).toContain(target.id);
    expect((await registry.execute('thread_info', { threadId: 'current' })).output).toContain(current.id);
    expect((await registry.execute('thread_read', { threadId: target.id, limit: 1 })).success).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
  });

  // case: S-373.6
  it('explains neighboring growth from the same snapshots as Studio without exposing source names', async () => {
    const { root, target, registry, dispatch } = await fixture();
    await saveContextSnapshot(root, target.id, {
      id: 'snapshot-1', iteration: 1, timestamp: '2026-12-15T10:00:00.000Z',
      modelWindowTokens: 1000, summaryThroughSequence: 0, totalTokens: 100,
      cache: { status: 'unknown' },
      sources: [{ kind: 'tool_result', name: '/private/customer.txt', tokens: 40 },
        { kind: 'chat', name: 'User', tokens: 60 }],
    });
    await saveContextSnapshot(root, target.id, {
      id: 'snapshot-2', iteration: 2, timestamp: '2026-12-15T10:01:00.000Z',
      modelWindowTokens: 1000, summaryThroughSequence: 0, totalTokens: 130,
      cache: { status: 'reported', inputTokens: 125, cachedTokens: 40 },
      sources: [{ kind: 'tool_result', name: '/private/customer.txt', tokens: 80 },
        { kind: 'chat', name: 'User', tokens: 50 }],
    });
    const ctx = { cwd: root } as Parameters<typeof contextHandler.execute>[0];
    const rest = await contextHandler.execute(ctx, { params: { sessionId: target.id } } as Parameters<typeof contextHandler.execute>[1]);
    const result = await registry.execute('thread_info', { threadId: target.id, detail: 'sources' });
    expect(result.success).toBe(true);
    const info = JSON.parse(result.output ?? '') as { context: unknown };
    expect(info.context).toMatchObject({
      totalTokens: rest.totalTokens, modelWindowTokens: rest.modelWindowTokens,
      capturedAt: rest.capturedAt, cache: rest.cache,
      timeline: [
        { totalTokens: 130, deltaTokens: 30, categoryDeltas: expect.arrayContaining([
          { kind: 'tool_result', deltaTokens: 40 }, { kind: 'chat', deltaTokens: -10 },
        ]) },
        { totalTokens: 100, deltaTokens: null, categoryDeltas: null },
      ],
    });
    expect(result.output).not.toContain('/private/customer.txt');
    expect(dispatch).not.toHaveBeenCalled();
  });

  // case: S-373.2
  // case: S-373.5
  it('continues bounded reads without duplicates and hides foreign IDs', async () => {
    const { sessions, target, registry, dispatch } = await fixture();
    await sessions.createUserTurn(target.id, 'Second message', 'run-target-2');
    const first = await registry.execute('thread_read', { threadId: target.id, limit: 1 });
    const page = JSON.parse(first.output ?? '') as { nextCursor: string; turns: Array<{ id: string; text: string }> };
    expect(page.turns).toHaveLength(1);
    expect(page.nextCursor).toBeTruthy();
    const second = await registry.execute('thread_read', { threadId: target.id, limit: 1, cursor: page.nextCursor });
    const tail = JSON.parse(second.output ?? '') as { nextCursor: string | null; turns: Array<{ id: string; text: string }> };
    expect(tail.turns).toHaveLength(1);
    expect(tail.turns[0]!.id).not.toBe(page.turns[0]!.id);
    expect(tail.turns[0]!.text).toBe('Second message');
    expect(tail.nextCursor).toBeNull();
    const foreignRoot = await mkdtemp(join(tmpdir(), 'agent-foreign-'));
    roots.push(foreignRoot);
    const foreign = await new SessionManager(foreignRoot).createSession({ mode: 'execute', task: 'Private', agentId: 'agent' });
    const denied = await registry.execute('thread_read', { threadId: foreign.id });
    const missing = await registry.execute('thread_read', { threadId: 'missing' });
    expect(denied).toEqual(missing);
    expect(denied.success).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  // case: S-373.3
  it('delivers once and rejects conflicting keys and cycles', async () => {
    const { registry, current, target, dispatch } = await fixture();
    const request = { threadId: target.id, message: 'Please review', idempotencyKey: 'key-1' };
    const first = await registry.execute('thread_send', request);
    expect(first.success).toBe(true);
    expect(await registry.execute('thread_send', request)).toEqual(first);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect((await registry.execute('thread_send', { ...request, message: 'Different' })).success).toBe(false);
    expect((await registry.execute('thread_send', { ...request, threadId: current.id })).success).toBe(false);
  });

  // case: S-373.4
  // case: S-373.5
  it('proposes compaction without applying it and rejects foreign IDs', async () => {
    const { registry, target, dispatch } = await fixture();
    expect((await registry.execute('thread_compact', { threadId: target.id })).success).toBe(true);
    expect((await registry.execute('thread_info', { threadId: '../other' })).success).toBe(false);
    expect((await registry.execute('thread_read', { threadId: 'missing' })).success).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
