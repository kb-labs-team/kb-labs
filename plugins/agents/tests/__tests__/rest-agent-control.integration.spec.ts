import { sessionScope, sessionTransport } from '../../src/rest/session-transport.js';
import {
  ActivityHost,
  ActivityService,
  InMemoryDocumentDatabase,
  InMemoryEventBus,
  bindPluginActivity,
  issueActivityScope,
  type ActivityContext,
} from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const provider = vi.hoisted(() => ({
  calls: [] as Array<{ messages: unknown; options: unknown; resolve: (value: unknown) => void }>,
  activity: undefined as ReturnType<typeof bindPluginActivity> | undefined,
  safety: vi.fn(),
  activityCreate: vi.fn(async () => { throw new Error('Activity unavailable'); }),
}));
vi.mock('@kb-labs/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useLLM: ({ tier }: { tier?: string }) => ({
      getProtocolCapabilities: () => ({ reasoningEfforts: ['low', 'medium', 'high'] }),
      chatWithTools: tier === 'small' ? async (messages: unknown, options: { metadata?: { usageCategory?: string } }) => {
        if (options.metadata?.usageCategory === 'safety') {
          provider.safety(tier, JSON.stringify(messages), options);
          return response('assess_tool_risk', { risk: 'low' });
        }
        return { content: '', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
      } : (messages: unknown, options: unknown) => new Promise(resolve => {
        provider.calls.push({ messages, options, resolve });
      }),
      complete: async (_prompt: string, options?: { systemPrompt?: string }) => {
        if (options?.systemPrompt?.includes('plan quality evaluator')) {
          return {
            content: 'SCORE: 0.90\nSPECIFICITY: 0.90\nACTIONABILITY: 0.90\nCOMPLETENESS: 0.90\nVERIFICATION: 0.90\nFEEDBACK:\nPlan meets quality threshold.',
            usage: { promptTokens: 1, completionTokens: 1 },
          };
        }
        return { content: '{"risk":"low","verdict":"allow","rationale":"Supported"}', usage: { promptTokens: 1, completionTokens: 1 } };
      },
    }),
    useActivity: () => provider.activity ?? ({ create: provider.activityCreate }),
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
import type { SessionBroadcastPayload } from '../../src/rest/run-manager.js';
import { RuntimeEngine } from '../../src/runtime/index.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { planRevision } from '../../src/rest/plan-revision.js';
import cliRun from '../../src/cli/commands/run.js';

function ledgerIds(dir: string, sessionId: string): string[] {
  const file = join(new SessionManager(dir).getSessionDir(sessionId), 'run-ledger.jsonl');
  return readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line).runId);
}

const roots: string[] = [];
function root() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-rest-')));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  provider.calls.length = 0;
  provider.activity = undefined;
  vi.clearAllMocks();
  for (const dir of roots.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});
function response(name: string, input: Record<string, unknown>) {
  return { content: '', usage: { promptTokens: 1, completionTokens: 1 }, toolCalls: [{ id: 'tool', name, input }] };
}
function context(cwd: string) {
  return { cwd, projectId: 'project', platform: { eventBus: new InMemoryEventBus(), logger: { debug() {}, info() {}, warn() {}, error() {} } } };
}

function activityFixture() {
  const docs = new InMemoryDocumentDatabase();
  const service = new ActivityService(docs);
  const human: ActivityContext = { tenantId: 'tenant', projectId: 'project', actorId: 'user', actorType: 'human',
    permissions: ['activity.read', 'activity.answer'] };
  provider.activity = bindPluginActivity(new ActivityHost(docs), issueActivityScope({
    tenantId: 'tenant', projectId: 'project', pluginId: 'agents', permissions: ['activity.read', 'activity.publish', 'activity.update'],
  }));
  return { service, human };
}

describe('real REST agent control and session stream', () => {
  // case: S-369.5
  it.each(['decline', 'approve'])('waits for a live Activity answer before running shell (%s)', async answer => {
    const dir = root();
    const ctx = context(dir);
    writeFileSync(join(dir, 'marker.txt'), '');
    const { service, human } = activityFixture();
    const started = await run.execute(ctx as unknown as Parameters<typeof run.execute>[0],
      { body: { task: 'Append a marker', toolPolicy: { mode: 'ask' } } } as Parameters<typeof run.execute>[1]);
    const events: SessionBroadcastPayload[] = [];
    const unsubscribe = sessionTransport(ctx.platform.eventBus).subscribe(
      sessionScope(ctx as unknown as Parameters<typeof sessionScope>[0]), started.sessionId, 'test', event => { events.push(event); });
    try {
      await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
      provider.calls[0]!.resolve(response('shell_exec', { command: 'printf done >> marker.txt' }));
      await vi.waitFor(async () => expect((await service.execute(human, 'activity.snapshot', { view: 'inbox' })).records).toHaveLength(1));
      const request = (await service.execute(human, 'activity.snapshot', { view: 'inbox' })).records[0]!;
      expect(readFileSync(join(dir, 'marker.txt'), 'utf8')).toBe('');
      await service.execute(human, 'activity.interaction.answer', {
        id: request.id, expectedVersion: 1, answer, requestKey: 'answer',
      });
      await vi.waitFor(() => expect(provider.calls).toHaveLength(2), { timeout: 3000 });
      expect(readFileSync(join(dir, 'marker.txt'), 'utf8')).toBe(answer === 'approve' ? 'done' : '');
      provider.calls[1]!.resolve(response('report', { answer: 'Reviewed' }));
      await vi.waitFor(() => expect(events.some(event => event.kind === 'run:completed')).toBe(true), { timeout: 5000 });
      expect(JSON.stringify(events)).toContain('toolConfirmations');
      expect(JSON.stringify(events)).toContain(request.id);
    } finally { unsubscribe(); }
  });

  // case: S-369.1
  it('shows a CLI approval prompt and waits for an Activity answer under Ask', async () => {
    const dir = root();
    const info = vi.fn();
    const { service, human } = activityFixture();
    const pending = cliRun.execute({ ...context(dir), host: 'cli', ui: { info } } as unknown as Parameters<typeof cliRun.execute>[0],
      { task: 'Check working directory', tier: 'medium', 'tool-policy': 'ask' });
    await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
    provider.calls[0]!.resolve(response('shell_exec', { command: 'pwd' }));
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith(expect.stringMatching(/pwd.*Activity/)));
    const request = (await service.execute(human, 'activity.snapshot', { view: 'inbox' })).records[0]!;
    expect(provider.calls).toHaveLength(1);
    await service.execute(human, 'activity.interaction.answer', {
      id: request.id, expectedVersion: 1, answer: 'approve', requestKey: 'answer',
    });
    await vi.waitFor(() => expect(provider.calls).toHaveLength(2), { timeout: 3000 });
    expect(JSON.stringify(provider.calls[1]!.messages)).toContain(dir);
    provider.calls[1]!.resolve(response('report', { answer: 'Checked' }));
    expect(await pending).not.toMatchObject({ ok: false });
  });

  // case: S-369.6
  it('uses Auto rules for scoped edits and requires human approval for a risky command even after a low score', async () => {
    const dir = root();
    execFileSync('git', ['init', '--quiet', dir]);
    writeFileSync(join(dir, 'package.json'), '{"value":0}');
    const { service, human } = activityFixture();
    const pending = cliRun.execute({ ...context(dir), host: 'cli' } as unknown as Parameters<typeof cliRun.execute>[0],
      { task: 'Check package.json', tier: 'medium', 'tool-policy': 'auto', json: true });
    const step = async (index: number, tool: string, input: Record<string, unknown>) => {
      await vi.waitFor(() => expect(provider.calls).toHaveLength(index + 1), { timeout: 3000 });
      provider.calls[index]!.resolve(response(tool, input));
    };
    await step(0, 'tool_search', { query: 'fs_replace' });
    await step(1, 'fs_read', { path: 'package.json' });
    await step(2, 'fs_replace', { path: 'package.json', match: '"value":0', replacement: '"value":1' });
    await vi.waitFor(() => expect(provider.calls).toHaveLength(4));
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toContain('"value":1');
    expect(provider.safety).not.toHaveBeenCalled();
    const command = 'git status --short --branch && git branch --show-current && cat package.json';
    await step(3, 'shell_exec', { command });
    expect(provider.safety).not.toHaveBeenCalled();
    const risky = 'printf unexpected >> package.json';
    await step(4, 'shell_exec', { command: risky });
    await vi.waitFor(() => expect(provider.safety).toHaveBeenCalledWith('small', expect.stringContaining(risky), expect.objectContaining({
      toolChoice: { type: 'function', function: { name: 'assess_tool_risk' } },
      tools: [expect.objectContaining({ name: 'assess_tool_risk' })],
    })));
    expect(JSON.stringify(provider.calls[4]!.messages)).toContain('?? package.json');
    await vi.waitFor(async () => expect((await service.execute(human, 'activity.snapshot', { view: 'inbox' })).records).toHaveLength(1));
    const request = (await service.execute(human, 'activity.snapshot', { view: 'inbox' })).records[0]!;
    await service.execute(human, 'activity.interaction.answer', {
      id: request.id, expectedVersion: 1, answer: 'decline', requestKey: 'answer',
    });
    await step(5, 'report', { answer: 'Checked' });
    // The operator declined the last operation. "Checked" alone is no recovery.
    expect(await pending).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: 'Checked' } });
    expect(provider.safety).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).not.toContain('unexpected');
  });

  // case: S-370.103
  it('keeps the public Studio ID for a direct session answer', async () => {
    const dir = root();
    const direct = vi.spyOn(RuntimeEngine.prototype, 'tryResolveDirectAnswer')
      .mockResolvedValueOnce({ answer: 'Earlier result', filesRead: [], confidence: 1 });
    try {
      const started = await run.execute(context(dir) as unknown as Parameters<typeof run.execute>[0],
        { body: { task: 'Recall the last result' } } as Parameters<typeof run.execute>[1]);
      await vi.waitFor(() => expect(ledgerIds(dir, started.sessionId)).toEqual([started.runId]));
      expect(provider.calls).toHaveLength(0);
    } finally { direct.mockRestore(); }
  });

  // case: S-370.103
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
      expect(ledgerIds(dir, started.sessionId)).toEqual([started.runId]);
    } finally { unsubscribe(); }
  });
  // case: S-370.103
  // case: S-372.1
  it('passes CLI reasoning effort through the real runner to the provider', async () => {
    const dir = root();
    writeFileSync(join(dir, 'value.txt'), 'original');
    const pending = cliRun.execute({ ...context(dir), host: 'cli' } as unknown as Parameters<typeof cliRun.execute>[0],
      { task: 'Read value.txt', tier: 'medium', 'reasoning-effort': 'high', sessionId: 'cli-id-check', json: true });
    await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
    expect(provider.calls[0]!.options).toMatchObject({ reasoningEffort: 'high' });
    provider.calls[0]!.resolve(response('fs_read', { path: 'value.txt' }));
    await vi.waitFor(() => expect(provider.calls).toHaveLength(2));
    expect(provider.calls[1]!.options).toMatchObject({ reasoningEffort: 'high' });
    provider.calls[1]!.resolve(response('report', { answer: 'Read value.txt.', confidence: 0.9 }));
    expect(await pending).not.toMatchObject({ ok: false });
    const session = new SessionManager(dir).getSessionDir('cli-id-check');
    const events = readFileSync(join(session, 'events.ndjson'), 'utf8').trim().split('\n');
    const runId = JSON.parse(events[0]!).runId;
    expect(runId).toBeTruthy();
    expect(JSON.parse(readFileSync(join(session, 'context-snapshots.json'), 'utf8')))
      .toEqual([expect.objectContaining({ runId }), expect.objectContaining({ runId })]);
    expect(ledgerIds(dir, 'cli-id-check')).toEqual([runId]);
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
      provider.calls[2]!.resolve(response('plan_validate', {}));
      await vi.waitFor(() => expect(provider.calls).toHaveLength(4));
      provider.calls[3]!.resolve(response('report', { answer: markdown, confidence: 0.9 }));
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

// case: S-367.7
// case: S-367.8
it('keeps the same owned worktree through queue, plan approval, execution and loss of the checkout', async () => {
  const { createTestWorktreeProvider } = await import('../helpers/test-worktree-provider.js');
  const { getAgentWorkspace } = await import('../../src/workspace/agent-workspace.js');
  const { SessionControls } = await import('../../src/rest/session-controls.js');
  const { default: executePlan } = await import('../../src/rest/handlers/execute-session-plan-handler.js');
  const dir = root();
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/value.ts'), 'original');
  git('add', 'src/value.ts');
  git('-c', 'user.email=fixture@example.test', '-c', 'user.name=Fixture', 'commit', '--quiet', '-m', 'fixture');
  const adapter = createTestWorktreeProvider(dir);
  const provision = vi.spyOn(adapter, 'materialize');
  const ctx = { ...context(dir), api: { workspace: adapter } } as unknown as Parameters<typeof run.execute>[0];
  const start = (body: Record<string, unknown>) => run.execute(ctx, { body } as Parameters<typeof run.execute>[1]);
  const reply = async (index: number, name: string, input: Record<string, unknown>) => {
    await vi.waitFor(() => expect(provider.calls).toHaveLength(index + 1), { timeout: 3000 });
    provider.calls[index]!.resolve(response(name, input));
  };
  const first = await start({ task: 'Update value', workspace: { mode: 'worktree' }, toolPolicy: { mode: 'full' } });
  const { sessionId } = first;
  const idle = (count: number) => vi.waitFor(async () => {
    expect(provider.calls, 'Unexpected LLM round after call ' + count).toHaveLength(count);
    expect((await SessionControls.read(dir, sessionId)).activeRunId, 'Run after call ' + count).toBeUndefined();
  }, { timeout: 3000 });
  const checkout = await getAgentWorkspace(first.runId, dir);
  expect(checkout).toBeDefined();
  await enqueueHandler.execute(ctx, { params: { sessionId }, body: { id: 'next', text: 'Read the updated value' } } as Parameters<typeof enqueueHandler.execute>[1]);
  await reply(0, 'shell_exec', { command: 'printf isolated > src/value.ts' });
  await reply(1, 'report', { answer: 'Updated the value' });
  await reply(2, 'fs_read', { path: 'src/value.ts' });
  await vi.waitFor(() => expect(provider.calls).toHaveLength(4));
  const queuedId = (await SessionControls.read(dir, sessionId)).activeRunId!;
  expect(await getAgentWorkspace(queuedId, dir)).toMatchObject({ rootPath: checkout!.rootPath, baseCommit: checkout!.baseCommit });
  expect(JSON.stringify(provider.calls[3]!.messages)).toContain('isolated');
  await reply(3, 'report', { answer: 'Value checked' });
  await idle(4);
  const plan = await start({ sessionId, task: 'Improve value handling', mode: 'plan' });
  expect(await getAgentWorkspace(plan.runId, dir)).toMatchObject({ rootPath: checkout!.rootPath });
  const markdown = '# Plan\n\n## Task\nImprove value handling.\nKeep existing behavior compatible.\n\n## Phase 1\n- Update src/value.ts to handle the new value.\n- Add coverage in tests/value.test.ts.\n\n## Verification\n- Run `pnpm test value`.\n- Check the test results.';
  await reply(4, 'fs_read', { path: 'src/value.ts' });
  await reply(5, 'plan_write', { content: markdown });
  await reply(6, 'plan_validate', {});
  await reply(7, 'report', { answer: markdown, confidence: 0.9 });
  await idle(8);
  const review = await getPlan.execute(ctx, { params: { sessionId } } as Parameters<typeof getPlan.execute>[1]);
  expect(review.plan?.executionOptions?.workspace?.sourceRef).toBe(checkout!.baseCommit);
  const input = { params: { sessionId }, body: { revision: review.revision } };
  await approve.execute(ctx, input as Parameters<typeof approve.execute>[1]);
  const execution = await executePlan.execute(ctx, input as Parameters<typeof executePlan.execute>[1]);
  expect(await getAgentWorkspace(execution.runId, dir)).toMatchObject({ rootPath: checkout!.rootPath });
  await reply(8, 'report', { answer: 'Done' });
  await idle(9);
  expect(readFileSync(join(dir, 'src/value.ts'), 'utf8')).toBe('original');
  expect(readFileSync(join(checkout!.rootPath, 'src/value.ts'), 'utf8')).toBe('isolated');
  await expect(start({ sessionId, task: 'Switch', workingDir: dir })).rejects.toThrow(/worktree|workspace/i);
  await expect(start({ sessionId, task: 'Switch', workspace: { mode: 'worktree', sourceRef: 'other' } })).rejects.toThrow(/worktree|workspace/i);
  git('worktree', 'remove', '--force', checkout!.rootPath);
  await expect(start({ sessionId, task: 'Read value' })).rejects.toThrow(/worktree|workspace/i);
  expect(provision).toHaveBeenCalledTimes(1);
}, 20000);
