import { sessionScope, sessionTransport } from '../../src/rest/session-transport.js';
import { InMemoryEventBus } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs, mkdtempSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const provider = vi.hoisted(() => ({
  calls: [] as Array<{ messages: unknown; resolve: (value: unknown) => void }>,
}));
vi.mock('@kb-labs/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual,
    useLLM: ({ tier }: { tier?: string }) => ({
      getProtocolCapabilities: () => ({ reasoningEfforts: ['low', 'medium', 'high'] }),
      chatWithTools: tier === 'small' ? undefined : (messages: unknown) => new Promise(resolve => provider.calls.push({ messages, resolve })),
      complete: async () => ({ content: '{"risk":"low"}', usage: { promptTokens: 1, completionTokens: 1 } }),
    }),
    useActivity: () => undefined, useAnalytics: () => undefined, useCache: () => undefined,
    useConfig: async () => undefined,
    useLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
  };
});

import run from '../../src/rest/handlers/run-handler.js';
import { RunManager, type SessionBroadcastPayload } from '../../src/rest/run-manager.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { SessionControls } from '../../src/rest/session-controls.js';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  provider.calls.length = 0;
  for (const root of roots.splice(0)) { rmSync(root, { recursive: true, force: true }); }
});
function response(name: string, input: Record<string, unknown>) {
  return { content: '', usage: { promptTokens: 1, completionTokens: 1 }, toolCalls: [{ id: 'tool', name, input }] };
}
function context(cwd: string) {
  return { cwd, projectId: 'project', platform: { eventBus: new InMemoryEventBus(), logger: { debug() {}, info() {}, warn() {}, error() {} } } };
}

describe('project thread delivery through REST', () => {
  // case: S-367.6
  it('resolves sessions only in the current project regardless of execution directory', async () => {
    const original = realpathSync(mkdtempSync(join(tmpdir(), 'thread-original-')));
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'thread-other-')));
    roots.push(original, other);
    const manager = new SessionManager(original);
    const session = await manager.createSession({ mode: 'execute', task: 'Fixture', agentId: 'agent' });
    const ctx = context(other) as unknown as Parameters<typeof run.execute>[0];
    await expect(run.execute(ctx, { body: { sessionId: session.id, task: 'Continue', workingDir: original } } as Parameters<typeof run.execute>[1]))
      .rejects.toThrow();
    expect(provider.calls).toHaveLength(0);
    const originalContext = context(original) as unknown as Parameters<typeof run.execute>[0];
    const events: SessionBroadcastPayload[] = [];
    const listener = (event: SessionBroadcastPayload) => { events.push(event); };
    const unsubscribe = sessionTransport(originalContext.platform.eventBus).subscribe(sessionScope(originalContext), session.id, 'test', listener);
    const subdir = join(original, 'packages', 'app');
    await fs.mkdir(subdir, { recursive: true });
    try {
      await run.execute(originalContext, { body: { sessionId: session.id, task: 'Continue', workingDir: subdir } } as Parameters<typeof run.execute>[1]);
      await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
      provider.calls[0]!.resolve(response('report', { answer: 'Done', confidence: 1 }));
      await vi.waitFor(() => expect(events.some(event => event.kind === 'run:completed')).toBe(true));
      expect((await manager.getTurns(session.id)).some(turn => turn.type === 'user')).toBe(true);
      expect(existsSync(join(subdir, '.kb', 'agents', 'sessions', session.id))).toBe(false);
    } finally { unsubscribe(); }
  });

  // case: S-373.3
  it('starts an idle target once and returns the same receipt on retry', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'thread-idle-')));
    roots.push(root);
    const ctx = context(root) as unknown as Parameters<typeof run.execute>[0];
    const manager = new SessionManager(root);
    const caller = await manager.createSession({ mode: 'execute', task: 'Caller', agentId: 'agent' });
    const target = await manager.createSession({ mode: 'execute', task: 'Neighbor', agentId: 'agent' });
    const events: SessionBroadcastPayload[] = [];
    const listener = (event: SessionBroadcastPayload) => { events.push(event); };
    const unsubscribe = sessionTransport(ctx.platform.eventBus).subscribe(sessionScope(ctx), caller.id, 'test', listener);
    try {
      await run.execute(ctx, { body: { sessionId: caller.id, task: 'Coordinate', toolPolicy: { mode: 'full' } } } as Parameters<typeof run.execute>[1]);
      await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
      const send = response('thread_send', { threadId: target.id, message: 'Review target task', idempotencyKey: 'idle-1' });
      provider.calls[0]!.resolve(response('tool_search', { query: 'thread_send' }));
      await vi.waitFor(() => expect(provider.calls).toHaveLength(2));
      provider.calls[1]!.resolve(send);
      await vi.waitFor(() => expect(provider.calls).toHaveLength(4));
      const targetCall = provider.calls.slice(2).find(call => Array.isArray(call.messages) &&
        call.messages.some((message: { role?: string; content?: string }) => message.role === 'user' && message.content?.includes('Review target task')));
      const callerCall = provider.calls.slice(2).find(call => call !== targetCall);
      expect(targetCall).toBeDefined();
      expect(callerCall).toBeDefined();
      callerCall!.resolve(send);
      await vi.waitFor(() => expect(provider.calls).toHaveLength(5));
      expect((await manager.getTurns(target.id)).filter(turn => turn.metadata.threadSenderId === caller.id)).toHaveLength(1);
      targetCall!.resolve(response('report', { answer: 'Reviewed', confidence: 1 }));
      provider.calls[4]!.resolve(response('report', { answer: 'Sent', confidence: 1 }));
      await vi.waitFor(() => expect(events.some(event => event.kind === 'run:completed')).toBe(true));
      expect(provider.calls).toHaveLength(5);
    } finally { unsubscribe(); }
  }, 20000);

  // case: S-373.3
  it('queues once for a busy target and dispatches with agent attribution', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'thread-rest-')));
    roots.push(root);
    const ctx = context(root) as unknown as Parameters<typeof run.execute>[0];
    const manager = new SessionManager(root);
    const caller = await manager.createSession({ mode: 'execute', task: 'Caller', agentId: 'agent' });
    const target = await manager.createSession({ mode: 'execute', task: 'Neighbor', agentId: 'agent' });
    const targetEvents: SessionBroadcastPayload[] = [];
    const listener = (event: SessionBroadcastPayload) => { targetEvents.push(event); };
    const unsubscribe = sessionTransport(ctx.platform.eventBus).subscribe(sessionScope(ctx), target.id, 'test', listener);
    try {
      await run.execute(ctx, { body: { sessionId: target.id, task: 'Work' } } as Parameters<typeof run.execute>[1]);
      await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
      await run.execute(ctx, { body: { sessionId: caller.id, task: 'Send a review request', toolPolicy: { mode: 'full' } } } as Parameters<typeof run.execute>[1]);
      await vi.waitFor(() => expect(provider.calls).toHaveLength(2));
      provider.calls[1]!.resolve(response('tool_search', { query: 'thread_send' }));
      await vi.waitFor(() => expect(provider.calls).toHaveLength(3));
      provider.calls[2]!.resolve(response('thread_send', { threadId: target.id, message: 'Please review', idempotencyKey: 'review-1' }));
      await vi.waitFor(() => expect(provider.calls).toHaveLength(4));
      const queued = await SessionControls.read(root, target.id);
      expect(queued.pendingMessages).toHaveLength(1);
      expect(queued.pendingMessages[0]).toMatchObject({ text: 'Please review', threadDelivery: { senderId: caller.id, lineage: [caller.id], policy: 'full' } });
      provider.calls[3]!.resolve(response('report', { answer: 'Queued', confidence: 1 }));
      provider.calls[0]!.resolve(response('report', { answer: 'Done', confidence: 1 }));
      await vi.waitFor(() => expect(provider.calls).toHaveLength(5), { timeout: 5000 });
      const turns = await manager.getTurns(target.id);
      expect(turns.some(turn => turn.metadata.threadSenderId === caller.id && turn.steps.some(step => step.type === 'text' && step.content === 'Please review'))).toBe(true);
      provider.calls[4]!.resolve(response('report', { answer: 'Reviewed', confidence: 1 }));
      await vi.waitFor(() => expect(targetEvents.filter(event => event.kind === 'run:completed')).toHaveLength(2));
      expect((await SessionControls.read(root, target.id)).pendingMessages).toHaveLength(0);
    } finally { unsubscribe(); }
  }, 20000);
});


// case: S-373.3
it('preserves the sender for readers during publication of the next turn snapshot', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'thread-snapshot-')));
  roots.push(root);
  const writer = new SessionManager(root);
  const reader = new SessionManager(root);
  const session = await writer.createSession({ mode: 'execute', task: 'Review', agentId: 'agent' });
  const sent = await writer.createUserTurn(session.id, 'Please review', 'review', 'request-1', 'sender');
  const responseTurn = { ...sent, id: 'answer', type: 'assistant' as const, sequence: 2, metadata: { agentId: 'agent' }, steps: [] };
  const write = fs.writeFile.bind(fs);
  let duringWrite: Awaited<ReturnType<typeof reader.getTurns>> | undefined;
  // Split a real file write precisely between truncation and the data write.
  const spy = vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (path, data, options) => {
    await write(path, '');
    duringWrite = await reader.getTurns(session.id);
    await write(path, data, options);
  });
  try {
    await writer.storeTurnSnapshot(session.id, responseTurn);
    expect(duringWrite).toEqual([sent]);
    expect(await reader.getTurns(session.id)).toEqual([sent, responseTurn]);
  } finally { spy.mockRestore(); }
});

// case: S-367.12
it('keeps follow-ups in the selected checkout regardless of previously visited package names', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'thread-scope-')));
  roots.push(root);
  const pkg = 'kb-labs-example';
  await fs.mkdir(join(root, pkg));
  await fs.writeFile(join(root, pkg, 'note.txt'), 'Measured output');
  const jobs: Promise<unknown>[] = [];
  const ctx = { ...context(root), waitUntil: (job: Promise<unknown>) => { jobs.push(job); } } as unknown as Parameters<typeof run.execute>[0];
  const manager = new SessionManager(root);
  const started = await run.execute(ctx, { body: { task: 'Read the note.' } } as Parameters<typeof run.execute>[1]);
  await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
  provider.calls[0]!.resolve(response('fs_read', { path: pkg + '/note.txt' }));
  await vi.waitFor(() => expect(provider.calls).toHaveLength(2));
  provider.calls[1]!.resolve(response('report', { answer: 'Measured output' }));
  await Promise.all(jobs);
  for (const workingDir of [undefined, join(root, pkg)]) {
    const next = provider.calls.length;
    const turn = await run.execute(ctx, { body: {
      task: 'Give more details', sessionId: started.sessionId, workingDir,
    } } as Parameters<typeof run.execute>[1]);
    await vi.waitFor(() => expect(provider.calls).toHaveLength(next + 1));
    provider.calls[next]!.resolve(response('report', { answer: 'Measured output' }));
    await Promise.all(jobs);
    const events = (await manager.getSessionEvents(started.sessionId)).filter(e => e.runId === turn.runId);
    expect(events.find(e => e.type === 'agent:start')?.metadata?.workingDir).toBe(workingDir ?? root);
  }
  expect(jobs).toHaveLength(3);
});

// case: S-368.6
it('routes equivalent Studio questions to the standard tier without classifying the wording', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'thread-route-')));
  roots.push(root);
  vi.stubEnv('KB_HOME', join(root, 'state'));
  const jobs: Promise<unknown>[] = [];
  const ctx = { ...context(root), waitUntil: (job: Promise<unknown>) => { jobs.push(job); } } as unknown as Parameters<typeof run.execute>[0];
  const manager = new SessionManager(root);
  const routes = [];
  for (const task of ['Explain this result.', 'Объясни результат.', 'Explica el resultado.', 'Explain ' + 'the result '.repeat(30)]) {
    const next = provider.calls.length;
    const turn = await run.execute(ctx, { body: { task, tier: 'auto' } } as Parameters<typeof run.execute>[1]);
    await vi.waitFor(() => expect(provider.calls).toHaveLength(next + 1));
    provider.calls[next]!.resolve(response('report', { answer: 'Done' }));
    await Promise.all(jobs);
    const events = await manager.getSessionEvents(turn.sessionId);
    routes.push(events.find(e => e.type === 'agent:start')?.metadata?.modelRouting);
  }
  expect(routes).toEqual(Array(4).fill(expect.objectContaining({ tier: 'medium', reason: expect.any(String) })));
});

// case: S-372.13
it('writes the Studio run index and compact trace without a second copy of conversation data', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'thread-trace-')));
  roots.push(root);
  vi.stubEnv('KB_HOME', join(root, 'state'));
  const jobs: Promise<unknown>[] = [];
  const ctx = { ...context(root), waitUntil: (job: Promise<unknown>) => { jobs.push(job); } } as unknown as Parameters<typeof run.execute>[0];
  const result = await run.execute(ctx, { body: { task: 'Private request 7001' } } as Parameters<typeof run.execute>[1]);
  await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
  provider.calls[0]!.resolve(response('report', { answer: 'Private answer 8002' }));
  await Promise.all(jobs);
  const { resolveTraceDir } = await import('../../src/tracing/trace-loader.js');
  const base = join(resolveTraceDir(root), result.runId);
  const index = JSON.parse(await fs.readFile(base + '-index.json', 'utf8'));
  expect(index.summary).toMatchObject({ status: 'success', eventCounts: { 'llm:end': 1, 'agent:end': 1 } });
  const raw = await fs.readFile(base + '.ndjson', 'utf8');
  expect(raw).not.toMatch(/Private request|Private answer|llm:debug|llm:stream/);
  const events = raw.trim().split('\n').map(line => JSON.parse(line));
  expect(events).toContainEqual(expect.objectContaining({ type: 'llm:end',
    data: expect.objectContaining({ promptTokens: 1, completionTokens: 1 }) }));
  const { SessionArtifactStore } = await import('../../src/store/index.js');
  const store = new SessionArtifactStore(root);
  const sessionTrace = await fs.readFile(store.getArtifactPath(result.sessionId, 'trace.ndjson'), 'utf8');
  expect(sessionTrace).toContain('llm:end');
  expect(sessionTrace).not.toMatch(/Private request|Private answer|llm:debug|llm:stream/);
  const session = RunManager.get(result.runId)!.sessionManager;
  const transcript = await session.getSessionEvents(result.sessionId);
  expect(JSON.stringify(transcript)).toContain('Private answer 8002');
  expect(transcript.some(event => event.type === 'llm:debug')).toBe(false);
});
