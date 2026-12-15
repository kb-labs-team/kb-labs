import { sessionScope, sessionTransport } from '../../src/rest/session-transport.js';
import { InMemoryEventBus } from '@kb-labs/core-platform/inmemory';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const provider = vi.hoisted(() => ({
  calls: [] as Array<{ messages: unknown; options: unknown; resolve: (value: unknown) => void }>,
  activityCreate: vi.fn(async () => { throw new Error('Activity unavailable'); }),
}));
vi.mock('@kb-labs/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useLLM: ({ tier }: { tier?: string }) => ({
      getProtocolCapabilities: () => ({ reasoningEfforts: ['low', 'medium', 'high'] }),
      chatWithTools: tier === 'small' ? undefined : (messages: unknown, options: unknown) => new Promise(resolve => {
        provider.calls.push({ messages, options, resolve });
      }),
      complete: async () => ({ content: '{"risk":"low","verdict":"allow","rationale":"Supported"}', usage: { promptTokens: 1, completionTokens: 1 } }),
    }),
    useActivity: () => ({ create: provider.activityCreate }),
    useAnalytics: () => undefined,
    useCache: () => undefined,
    useConfig: async () => undefined,
    useLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
  };
});

import run from '../../src/rest/handlers/run-handler.js';
import correct from '../../src/rest/handlers/correct-handler.js';
import stop from '../../src/rest/handlers/stop-handler.js';
import approve from '../../src/rest/handlers/approve-session-plan-handler.js';
import getPlan from '../../src/rest/handlers/get-session-plan-handler.js';
import { enqueueHandler } from '../../src/rest/handlers/session-queue-handler.js';
import { RunManager, type SessionBroadcastPayload } from '../../src/rest/run-manager.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { planRevision } from '../../src/rest/plan-revision.js';
import cliRun from '../../src/cli/commands/run.js';

const roots: string[] = [];
function root() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-rest-')));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  provider.calls.length = 0;
  vi.clearAllMocks();
  for (const dir of roots.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});
function response(name: string, input: Record<string, unknown>) {
  return { content: '', usage: { promptTokens: 1, completionTokens: 1 }, toolCalls: [{ id: 'tool', name, input }] };
}
function context(cwd: string) {
  return { cwd, projectId: 'project', platform: { eventBus: new InMemoryEventBus(), logger: { debug() {}, info() {}, warn() {}, error() {} } } };
}

describe('real REST agent control and session stream', () => {
  // case: S-364.23
  it('finishes an ordinary answer without a confidence value or another provider call', async () => {
    const dir = root();
    const ctx = context(dir);
    const started = await run.execute(ctx as unknown as Parameters<typeof run.execute>[0],
      { body: { task: 'Say hello' } } as Parameters<typeof run.execute>[1]);
    const events: SessionBroadcastPayload[] = [];
    const listener = (event: SessionBroadcastPayload) => { events.push(event); };
    const unsubscribe = sessionTransport(ctx.platform.eventBus).subscribe(sessionScope(ctx as unknown as Parameters<typeof sessionScope>[0]), started.sessionId, 'test', listener);
    try {
      await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
      provider.calls[0]!.resolve(response('report', { answer: 'Hello!' }));
      await vi.waitFor(() => expect(events.some(event => event.kind === 'run:completed')).toBe(true));
      expect(events.find(event => event.kind === 'run:completed')).toMatchObject({ success: true });
      expect(provider.calls).toHaveLength(1);
    } finally { unsubscribe(); }
  });
  // case: S-372.1
  it('passes CLI reasoning effort through the real runner to the provider', async () => {
    const dir = root();
    writeFileSync(join(dir, 'value.txt'), 'original');
    const pending = cliRun.execute({ ...context(dir), host: 'cli' } as unknown as Parameters<typeof cliRun.execute>[0],
      { task: 'Read value.txt', tier: 'medium', 'reasoning-effort': 'high', json: true });
    await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
    expect(provider.calls[0]!.options).toMatchObject({ reasoningEffort: 'high' });
    provider.calls[0]!.resolve(response('fs_read', { path: 'value.txt' }));
    await vi.waitFor(() => expect(provider.calls).toHaveLength(2));
    expect(provider.calls[1]!.options).toMatchObject({ reasoningEffort: 'high' });
    provider.calls[1]!.resolve(response('report', { answer: 'Read value.txt.', confidence: 0.9 }));
    expect(await pending).not.toMatchObject({ ok: false });
  });
  // case: S-365.1
  // case: S-365.3
  it('routes once at the next boundary, stops without another tool, and survives Activity outage', async () => {
    const dir = root();
    writeFileSync(join(dir, 'value.txt'), 'original');
    const ctx = context(dir);
    const started = await run.execute(ctx as unknown as Parameters<typeof run.execute>[0],
      { body: { task: 'Read value.txt' } } as Parameters<typeof run.execute>[1]);
    const events: SessionBroadcastPayload[] = [];
    const listener = (event: SessionBroadcastPayload) => { events.push(event); };
    const unsubscribe = sessionTransport(ctx.platform.eventBus).subscribe(sessionScope(ctx as unknown as Parameters<typeof sessionScope>[0]), started.sessionId, 'test', listener);
    try {
      await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
      const queued = await enqueueHandler.execute(ctx as unknown as Parameters<typeof enqueueHandler.execute>[0],
        { params: { sessionId: started.sessionId }, body: { id: 'queued-1', text: 'Follow up later' } } as Parameters<typeof enqueueHandler.execute>[1]);
      expect(queued).toMatchObject({ outcome: 'queued', pendingMessages: [{ id: 'queued-1', text: 'Follow up later' }] });
      const routed = await correct.execute(ctx as unknown as Parameters<typeof correct.execute>[0],
        { params: { runId: started.runId }, body: { message: 'Keep the file unchanged' } } as Parameters<typeof correct.execute>[1]);
      expect(routed).toMatchObject({ applied: false, routedTo: [expect.any(String)] });
      provider.calls[0]!.resolve(response('fs_read', { path: 'value.txt' }));
      await vi.waitFor(() => expect(provider.calls).toHaveLength(2));
      expect(JSON.stringify(provider.calls[1]!.messages)).toContain('Keep the file unchanged');
      expect(events.filter(event => event.kind === 'correction' && event.applied)).toHaveLength(1);
      const stopped = await stop.execute(ctx as unknown as Parameters<typeof stop.execute>[0],
        { params: { runId: started.runId }, body: {} } as Parameters<typeof stop.execute>[1]);
      expect(stopped.finalStatus).toBe('stopping');
      provider.calls[1]!.resolve(response('fs_replace', { path: 'value.txt', match: 'original', replacement: 'changed' }));
      await vi.waitFor(() => expect(events.some(event => event.kind === 'run:completed')).toBe(true));
      expect(readFileSync(join(dir, 'value.txt'), 'utf8')).toBe('original');
      expect(provider.calls).toHaveLength(2);
      expect(events.some(event => event.kind === 'queue')).toBe(true);
      const late = await correct.execute(ctx as unknown as Parameters<typeof correct.execute>[0],
        { params: { runId: started.runId }, body: { message: 'Too late' } } as Parameters<typeof correct.execute>[1]);
      expect(late.applied).toBe(false);
      expect(late.routedTo).toEqual([]);
      expect(provider.activityCreate).toHaveBeenCalledTimes(1);
    } finally { unsubscribe(); }
  });

  // case: S-368.3
  // case: S-369.1
  it('creates a reviewable session plan under Ask and approves its current revision', async () => {
    const dir = root();
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src/value.ts'), 'export const value = 1;');
    symlinkSync(dir, join(dir, 'linked-root'), 'dir');
    const ctx = context(join(dir, 'linked-root'));
    const started = await run.execute(ctx as unknown as Parameters<typeof run.execute>[0],
      { body: { task: 'Improve value handling', mode: 'plan', toolPolicy: { mode: 'ask' } } } as Parameters<typeof run.execute>[1]);
    const events: SessionBroadcastPayload[] = [];
    const listener = (event: SessionBroadcastPayload) => { events.push(event); };
    const unsubscribe = sessionTransport(ctx.platform.eventBus).subscribe(sessionScope(ctx as unknown as Parameters<typeof sessionScope>[0]), started.sessionId, 'test', listener);
    try {
      await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
      const markdown = '# Plan\n\n## Task\nImprove value handling.\nKeep existing behavior compatible.\n\n## Phase 1\n- Update src/value.ts to handle the new value.\n- Add coverage in tests/value.test.ts.\n\n## Verification\n- Run `pnpm test value`.\n- Check the test results.';
      provider.calls[0]!.resolve(response('fs_read', { path: 'src/value.ts' }));
      await vi.waitFor(() => expect(provider.calls).toHaveLength(2));
      provider.calls[1]!.resolve(response('plan_write', { content: markdown }));
      await vi.waitFor(() => expect(provider.calls).toHaveLength(3));
      provider.calls[2]!.resolve(response('report', { answer: markdown, confidence: 0.9 }));
      await vi.waitFor(() => expect(events.some(event => event.kind === 'run:completed')).toBe(true));
      const manager = new SessionManager(dir);
      expect(events.find(event => event.kind === 'run:completed')).toMatchObject({ success: true });
      const plan = JSON.parse(readFileSync(manager.getSessionPlanPath(started.sessionId), 'utf8')) as Parameters<typeof planRevision>[0];
      expect(plan).toMatchObject({ status: 'draft', markdown });
      expect(plan.phases.length).toBeGreaterThan(0);
      const spec = { markdown: '## Detailed specification\n\nChange src/value.ts exactly.' };
      writeFileSync(manager.getSessionSpecPath(started.sessionId), JSON.stringify(spec));
      const review = await getPlan.execute(ctx as unknown as Parameters<typeof getPlan.execute>[0],
        { params: { sessionId: started.sessionId } } as Parameters<typeof getPlan.execute>[1]);
      expect(review.specMarkdown).toBe(spec.markdown);
      expect(review.revision).toBe(planRevision(plan, spec));
      const approved = await approve.execute(ctx as unknown as Parameters<typeof approve.execute>[0],
        { params: { sessionId: started.sessionId }, body: { revision: review.revision } } as Parameters<typeof approve.execute>[1]);
      expect(approved.plan.status).toBe('approved');
    } finally { unsubscribe(); }
  });

  // case: S-368.3
  it('rejects approval of a changed plan revision', async () => {
    const dir = root();
    const manager = new SessionManager(dir);
    const session = await manager.createSession({ mode: 'plan', task: 'Plan fixture', agentId: 'fixture' });
    const path = manager.getSessionPlanPath(session.id);
    mkdirSync(join(path, '..'), { recursive: true });
    const plan = { id: 'plan-1', task: 'Plan fixture', status: 'draft', steps: [] } as unknown as Parameters<typeof planRevision>[0];
    const revision = planRevision(plan);
    writeFileSync(path, JSON.stringify({ ...plan, task: 'Changed plan' }));
    await expect(approve.execute(context(dir) as unknown as Parameters<typeof approve.execute>[0],
      { params: { sessionId: session.id }, body: { revision } } as Parameters<typeof approve.execute>[1]))
      .rejects.toThrow(/Plan changed/);
  });
});
