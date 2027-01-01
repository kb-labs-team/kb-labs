import { TurnAssembler } from '../../src/core/planning/turn-assembler.js';
import type { AgentEvent } from '../../src/contracts/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = vi.hoisted(() => ({
  calls: [] as Array<{ name: string; input: Record<string, unknown>; content?: string }>,
  requests: 0,
  evaluation: '',
  schemas: [] as string[][],
  systems: [] as string[],
  tails: [] as Array<string | undefined>,
}));
vi.mock('@kb-labs/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual,
    useLLM: ({ tier }: { tier?: string }) => ({
      complete: async () => ({ content: script.evaluation || '{"risk":"low"}', usage: { promptTokens: 1, completionTokens: 1 } }),
      chatWithTools: tier === 'small' ? undefined : async (messages: Array<{ role: string; content?: string }>, options: { tools: { name: string }[] }) => {
        script.schemas.push(options.tools.map(tool => tool.name));
        script.systems.push(messages.filter(m => m.role === 'system').map(m => m.content).join(' '));
        script.tails.push(messages.at(-1)?.content);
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

import { RuntimeEngine } from '../../src/runtime/index.js';
import { readContextReport } from '../../src/core/planning/context-snapshot.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { SDKAgentRunner } from '../../src/core/core/runner.js';
import { createCoreToolPack } from '../../src/core/tools/core-tool-pack.js';
import { AgentSDK } from '../../src/sdk/index.js';
import { createAskUserTool } from '../../src/tools/tools/interaction/interaction.js';
import { createToolRegistry } from '../../src/tools/index.js';
import { createProjectThreadService } from '../../src/tools/tools/threads/thread-service.js';

const roots: string[] = [];
afterEach(async () => {
  script.schemas.length = 0;
  script.systems.length = 0;
  script.tails.length = 0;
  script.calls.length = 0;
  script.requests = 0;
  script.evaluation = '';
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

describe('thread tools in an agent run', () => {
  // case: S-370.110
  it('leaves the actual user request last on entry to the provider', async () => {
    const root = await mkdtemp(join(tmpdir(), 'entry-context-'));
    roots.push(root);
    const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir: root })));
    const task = 'Keep the delivery date in this conversation. Reply with the day alone. Monday.';
    script.calls.push({ name: 'report', input: { answer: 'Monday', confidence: 1 } });
    await new SDKAgentRunner({ workingDir: root, maxIterations: 4, temperature: 0, deadlineMs: Date.now() + 180000 }, sdk).execute(task);
    expect(script.tails).toEqual([task]);
  });

  // case: S-370.111
  it('uses the same authority boundary for conversation corrections and edits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'conversation-context-'));
    roots.push(root);
    for (const task of ['Change the date in this chat only.', 'Change the date in calendar.txt.']) {
      const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir: root })));
      script.calls.push({ name: 'report', input: { answer: 'Monday', confidence: 1 } });
      await new SDKAgentRunner({ workingDir: root, maxIterations: 4, temperature: 0 }, sdk).execute(task);
    }
    expect(script.requests).toBe(2);
    const core = script.systems.map(text => text.split('# Working directory')[0]);
    expect(core[0]).toEqual(core[1]);
    expect(core[0]).toContain('Conversation updates');
    expect(core[0]).toContain('# Requested edits');
  });

  // case: S-473.28
  // case: S-488.12
  it('does not simulate a human answer when a terminal is unavailable', async () => {
    vi.stubEnv('CI', 'true');
    try {
      const result = await createAskUserTool({ workingDir: '.' }).executor({ question: 'Connect plugin?' });
      expect(result).toMatchObject({ success: false });
      expect(JSON.stringify(result)).not.toContain('Auto-answer');
    } finally { vi.unstubAllEnvs(); }
  });

  // case: S-488.12
  // case: S-472.8
  // case: S-472.9
  it.each(['dev', 'read-only'] as const)('exposes edits on the first request only for a developer (%s)', async accessProfile => {
    const root = await mkdtemp(join(tmpdir(), 'tools-runner-'));
    roots.push(root);
    const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir: root })));
    script.calls.push({ name: 'report', input: { answer: 'Done', confidence: 1 } });
    await new SDKAgentRunner({
      workingDir: root, maxIterations: 2, temperature: 0, toolPolicy: { mode: 'ask', accessProfile, confirm: async () => false },
    }, sdk).execute('Check tools');
    if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI) { expect(script.schemas[0]!).not.toContain('ask_user'); }
    if (accessProfile === 'dev') { expect(script.schemas[0]!).toContain('shell_exec'); }
    for (const edit of ['fs_write', 'fs_patch', 'fs_replace']) {
      expect(script.schemas[0]!.includes(edit), edit).toBe(accessProfile === 'dev');
    }
  });

  // case: S-471.6
  it.each([false, true])('publishes the validator decision before claiming completion (direct %s)', async direct => {
    const root = await mkdtemp(join(tmpdir(), 'blocked-runner-'));
    roots.push(root);
    const caller = await new SessionManager(root).createSession({ mode: 'execute', task: 'Caller', agentId: 'agent' });
    const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir: root, sessionId: caller.id })));
    const block = vi.spyOn(RuntimeEngine.prototype, 'completeRun').mockResolvedValueOnce({
      persisted: false, blockedByPolicy: true, validationResults: [{ verdict: 'block', rationale: 'No artifact' }], artifactResults: [],
    });
    const answer = vi.spyOn(RuntimeEngine.prototype, 'tryResolveDirectAnswer')
      .mockResolvedValueOnce(direct ? { answer: 'Done', confidence: 1, filesRead: [] } : null);
    try {
      script.calls.push({ name: 'report', input: { answer: 'Done', confidence: 1 } });
      const ends: unknown[] = [];
      const result = await new SDKAgentRunner({
        workingDir: root, sessionId: caller.id, runId: 'run-block', maxIterations: 4, temperature: 0,
        onEvent: event => { if (event.type === 'agent:end') { ends.push(event.data); } },
      }, sdk).execute('Check the outcome');
      expect(result.success).toBe(false);
      expect(result.summary).toContain('Required output validation did not pass');
      expect(result.summary).not.toContain('No artifact');
      expect(ends).toEqual([expect.objectContaining({ success: false, summary: result.summary })]);
    } finally { block.mockRestore(); answer.mockRestore(); }
  });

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
  // case: S-369.18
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
    // The attempted send was denied and the final report never resolved it.
    expect(result).toMatchObject({ success: false, metrics: { stopReasonCode: 'report_incomplete' } });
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

// case: S-473.13, S-473.21
it.each(['interactive', 'missing', 'offline', 'failed', 'auto', 'inspect-only'])('negotiates edit schemas in %s sessions', async kind => {
  const root = await mkdtemp(join(tmpdir(), 'schema-runner-'));
  roots.push(root);
  const caller = await new SessionManager(root).createSession({ mode: 'execute', task: 'Caller', agentId: 'agent' });
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir: root, sessionId: caller.id })));
  const eager = kind === 'interactive' || kind === 'auto';
  const confirm = vi.fn(async () => false);
  script.calls.push(
    { name: 'tool_search', input: { query: 'memory' } },
    { name: 'tool_search', input: { query: 'fs_write' } },
    ...(!eager && kind !== 'inspect-only' ? [{ name: 'fs_write', input: { path: 'example.txt', content: 'new' } }] : []),
    { name: 'report', input: { answer: 'End', confidence: 1 } },
  );
  const result = await new SDKAgentRunner({
    workingDir: root, sessionId: caller.id, runId: 'scope', maxIterations: 5, temperature: 0,
    toolPolicy: {
      mode: kind === 'auto' ? 'auto' : 'ask',
      ...(kind === 'missing' ? {} : {
        confirm,
        canConfirm: async () => {
          if (kind === 'failed') { throw new Error('Host unavailable'); }
          return kind === 'interactive';
        },
      }),
    },
  }, sdk).execute('Inspect the available tools.');
  expect(script.schemas[0]).toEqual(expect.arrayContaining(['report', 'fs_read']));
  for (const name of ['fs_write', 'fs_replace']) { expect(script.schemas[0]?.includes(name)).toBe(eager); }
  expect(script.systems[0]?.includes('No confirmation channel')).toBe(!eager);
  expect(script.schemas[1]).toContain('memory_get');
  expect(script.schemas[1]?.includes('memory_finding')).toBe(eager);
  expect(script.schemas[2]?.includes('fs_write')).toBe(eager);
  expect(confirm).not.toHaveBeenCalled();
  expect(result.success).toBe(eager || kind === 'inspect-only');
  expect(result.filesCreated).toEqual([]);
  expect(script.calls).toHaveLength(0);
});

describe.each(['model', 'recall'])('terminal validation on %s', route => {
  // case: S-473.14, S-473.18, S-473.29
  it.each(['allow', 'block', 'throw', 'missing', 'abort', 'empty', ...(route === 'model' ? ['incomplete'] : [])])('publishes the settled %s result once', async verdict => {
    const root = await mkdtemp(join(tmpdir(), 'terminal-runner-'));
    roots.push(root);
    const caller = await new SessionManager(root).createSession({ mode: 'execute', task: 'Caller', agentId: 'agent' });
    const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir: root, sessionId: caller.id })));
    const answers: string[] = [];
    const controller = new AbortController();
    sdk.registerRuntimeProfile({
      id: 'terminal', mode: 'autonomous',
      completionPolicy: { requireValidatorsToPass: true },
      sessionRecallResolvers: route === 'recall' ? [{ id: 'memory', resolve: () => ({ answer: 'draft', confidence: 1 }) }] : [],
      resultMappers: [{ id: 'mapper', map: () => ({ summary: verdict === 'empty' ? ' ' : 'mapped', taskResult: { success: true } }) }],
      outputValidators: [{ id: 'validator', validate({answer}) {
        answers.push(answer);
        if (verdict === 'abort') { controller.abort(); }
        if (verdict === 'throw') { throw new Error('private data'); }
        if (verdict === 'missing') { return null; }
        return { verdict: verdict === 'block' ? 'block' : 'allow', rationale: 'Check output ' + answer };
      } }],
    });
    if (route === 'model') {
      script.calls.push({name: 'report', input: { answer: 'draft', confidence: 1,
        ...(verdict === 'incomplete' ? {status: 'incomplete', blocker: 'No permission'} : {}) }});
    }
    const events: AgentEvent[] = [];
    const result = await new SDKAgentRunner({
      ...(route === 'model' ? { mode: {mode: 'execute' as const} } : {}), abortSignal: controller.signal, workingDir: root, sessionId: caller.id, runId: 'terminal', maxIterations: 4, temperature: 0,
      onEvent: event => { events.push(event); },
    }, sdk).execute('Finish the task.');
    const accepted = verdict === 'allow';
    expect(result.success).toBe(accepted);
    expect(answers).toEqual(verdict === 'empty' ? [] : ['mapped']);
    expect(script.requests).toBe(route === 'recall' ? 0 : 1);
    expect(result.summary).not.toContain('private data');
    if (accepted) { expect(result.summary).toBe('mapped'); }
    else if (verdict !== 'incomplete') { expect(result.summary).not.toContain('mapped'); }
    const end = events.filter(event => event.type === 'agent:end');
    expect(end).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('draft');
    if (!accepted && verdict !== 'incomplete') { expect(JSON.stringify([events, result])).not.toContain('mapped'); }
    expect(end[0]?.data.iterations).toBe(result.iterations);
    expect(end[0]?.data.tokensUsed).toBe(result.tokensUsed);
    expect(end[0]?.data).toMatchObject({success: accepted, summary: result.summary});
    const assembler = new TurnAssembler();
    expect(events.map(event => assembler.processEvent(event)).at(-1)?.status).toBe(accepted ? 'completed' : verdict === 'abort' ? 'cancelled' : 'failed');
  });
});

// case: S-473.15
it('records unchecked edits separately from successful execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'unchecked-runner-'));
  roots.push(root);
  const caller = await new SessionManager(root).createSession({ mode: 'execute', task: 'Caller', agentId: 'agent' });
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir: root, sessionId: caller.id })));
  script.calls.push(
    { name: 'fs_write', input: { path: 'example.txt', content: 'new' } },
    { name: 'fs_read', input: { path: 'example.txt' } },
    { name: 'report', input: { answer: 'Done', confidence: 1 } },
  );
  const events: AgentEvent[] = [];
  const analytics = { track: vi.fn(async () => {}) };
  const result = await new SDKAgentRunner({
    workingDir: root, sessionId: caller.id, runId: 'unchecked', maxIterations: 5, temperature: 0, analytics,
    onEvent: event => { events.push(event); },
  }, sdk).execute('Create example.txt and read it back.');
  expect(result.filesCreated).toContain('example.txt');
  const expected = { success: true, changeVerification: { status: 'unverified' } };
  expect(result).toMatchObject(expected);
  expect(events.find(event => event.type === 'agent:end')?.data).toMatchObject(expected);
  expect(analytics.track).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    qualityGate: expect.objectContaining({status: 'partial', reasons: expect.arrayContaining(['changes_unverified'])}),
  }));
});

// case: S-473.22
it.each([true, false])('requires a session runtime only for blocking validation (%s)', async required => {
  const root = await mkdtemp(join(tmpdir(), 'sessionless-validation-'));
  roots.push(root);
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({workingDir: root})));
  if (required) {
    sdk.registerRuntimeProfile({
      id: 'required', mode: 'autonomous', completionPolicy: { requireValidatorsToPass: true },
      outputValidators: [{ id: 'check', validate: () => ({ verdict: 'block', rationale: 'Blocked by test profile.' }) }],
    });
  }
  script.calls.push({name: 'report', input: {answer: 'private draft', confidence: 1}});
  const events: AgentEvent[] = [];
  const result = await new SDKAgentRunner({
    mode: {mode: 'execute'}, workingDir: root, runId: 'sessionless', maxIterations: 4, temperature: 0,
    onEvent: event => { events.push(event); },
  }, sdk).execute('Answer the question.');
  expect(script.requests).toBe(required ? 0 : 1);
  expect(result.success).toBe(!required);
  if (required) { expect(JSON.stringify([result, events])).not.toContain('private draft'); }
});

// case: S-473.26
it.each(['model', 'recall', 'missing', 'accepted'])('keeps required validation across SDK profiles (%s)', async route => {
  const root = await mkdtemp(join(tmpdir(), 'profile-completion-'));
  roots.push(root);
  const caller = await new SessionManager(root).createSession({ mode: 'execute', task: 'Caller', agentId: 'agent' });
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir: root, sessionId: caller.id })));
  const write = vi.fn();
  const events: AgentEvent[] = [];
  const allowed = route === 'accepted';
  const required = () => sdk.registerRuntimeProfile({
    id: 'check-required', mode: 'autonomous', completionPolicy: { requireValidatorsToPass: true },
  });
  if (!allowed) { required(); }
  sdk.registerRuntimeProfile({
    id: 'delivery', mode: 'autonomous',
    completionPolicy: route === 'recall' ? { requireValidatorsToPass: false } : { requireReportTool: true },
    outputValidators: route === 'missing' ? [] : [{
      id: 'review', validate: () => ({ verdict: allowed ? 'allow' : 'block', rationale: 'reviewed' }),
    }],
    artifactWriters: [{ id: 'save', write }],
    sessionRecallResolvers: route === 'recall' ? [{ id: 'recall', resolve: () => ({ answer: 'private draft', confidence: 1 }) }] : [],
  });
  if (allowed) { required(); }
  script.calls.push({name: 'report', input: {answer: 'private draft', confidence: 1}});
  const result = await new SDKAgentRunner({
    workingDir: root, sessionId: caller.id, runId: 'profile-completion', maxIterations: 4, temperature: 0,
    onEvent: event => { events.push(event); },
  }, sdk).execute('Finish the task.');
  expect(result.success).toBe(allowed);
  expect(script.requests).toBe(route === 'missing' || route === 'recall' ? 0 : 1);
  expect(write).toHaveBeenCalledTimes(allowed ? 1 : 0);
  if (!allowed) { expect(JSON.stringify([events, result])).not.toContain('private draft'); }
});

// case: S-473.27
it('shows consistent edit and read counts in the same execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'line-counts-'));
  roots.push(root);
  const caller = await new SessionManager(root).createSession({ mode: 'execute', task: 'Caller', agentId: 'agent' });
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir: root, sessionId: caller.id })));
  const path = 'example.txt';
  script.calls.push(
    { name: 'fs_write', input: { path, content: 'first\nold\n' } },
    { name: 'fs_replace', input: { path, match: 'old', replacement: 'last' } },
    { name: 'fs_read', input: { path } },
    { name: 'report', input: { answer: 'Done', confidence: 1 } },
  );
  const outputs: string[] = [];
  const result = await new SDKAgentRunner({
    workingDir: root, sessionId: caller.id, runId: 'line-counts', maxIterations: 6, temperature: 0,
    onEvent: event => {
      if (event.type === 'tool:end') { outputs.push(String(event.data.output)); }
    },
  }, sdk).execute('Write two lines, edit the second and read the file.');
  expect(result.success).toBe(true);
  expect(outputs[1]).toContain('File now has 2 lines');
  expect(outputs[2]).toContain('Lines: 1-2 of 2');
});

// case: S-473.28
it.each(['read-only', 'dev', 'no-channel', 'no-grant'] as const)('filters initial and discovered tools for %s', async mode => {
  const root = await mkdtemp(join(tmpdir(), 'effective-tools-'));
  roots.push(root);
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({workingDir: root})));
  script.calls.push(
    {name: 'tool_search', input: {query: 'fs_write'}},
    {name: 'report', input: {answer: 'Inspected', confidence: 1}},
  );
  const confirm = vi.fn(async () => false);
  await new SDKAgentRunner({
    workingDir: root, maxIterations: 4, temperature: 0,
    ...(mode === 'no-grant' ? {rbac: {permissions: []}} : {}),
    toolPolicy: {
      mode: mode === 'no-channel' ? 'ask' : 'auto',
      accessProfile: mode === 'read-only' ? 'read-only' : 'dev',
      ...(mode === 'no-channel' ? {} : {confirm}),
    },
  }, sdk).execute('Check tool availability');
  expect(script.schemas).toHaveLength(2);
  for (const names of script.schemas) {
    expect(names).toContain('fs_read');
    expect(names.includes('fs_write')).toBe(mode === 'dev');
  }
  expect(confirm).not.toHaveBeenCalled();
});

// case: S-473.31
it('binds a shared SDK registry to the active task and its own output files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'output-scope-'));
  roots.push(root);
  // Published core and tools are separate bundles, each with its own module state.
  vi.resetModules();
  const tools = await import('../../src/tools/index.js');
  const sdk = new AgentSDK().register(createCoreToolPack(tools.createToolRegistry({workingDir: root})));
  const path = 'example.txt';
  const claim = { name: 'report', input: { answer: 'Done', outputFiles: [path] } };
  const run = (runId: string) => new SDKAgentRunner({
    workingDir: root, runId, maxIterations: 3, temperature: 0,
  }, sdk).execute('Write the requested file.');
  script.calls.push({name:'fs_write', input:{path, content:'one'}}, claim);
  expect((await run('first')).success).toBe(true);
  script.calls.push(claim, claim, claim);
  expect((await run('second')).success).toBe(false);
  script.calls.length = 0;
  script.calls.push({name:'report', input:{answer:'No action requested.'}});
  expect((await new SDKAgentRunner({ workingDir: root, runId: 'third', maxIterations: 2, temperature: 0 }, sdk)
    .execute('Say hello.')).success).toBe(true);
});

// case: S-473.32
it.each([true, false])('uses the selected checker and disposes it once, evidence=%s', async verified => {
  const workingDir = await mkdtemp(join(tmpdir(), 'checker-'));
  roots.push(workingDir);
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({workingDir})));
  const close = vi.fn(async () => {});
  const name = 'inspect_output';
  const inspect = vi.fn(async () => ({success: true, output: 'done', metadata: {verified}}));
  const open = vi.fn(async () => ({
    name, isolated: true, instructions: 'Check the output.', close,
    pack: {id: 'output-checks', namespace: 'output', priority: 100, version: '1.0.0', conflictPolicy: 'error' as const,
      tools: [{definition: {type: 'function' as const, function: {name, description: 'Check', parameters: {type:'object' as const, properties:{}}}},
        verification: {hasEvidence: (result: {metadata?: Record<string, unknown>}) => result.metadata?.verified === true},
        capability: 'verification', execute: inspect}]},
  }));
  script.calls.push({name, input: {}}, {name:'report', input:{answer:'Done'}});
  const result = await new SDKAgentRunner({workingDir, maxIterations: 2, temperature: 0,
    verification: {selection: 'current', open},
  }, sdk).execute('Check the output.');
  expect(open).toHaveBeenCalledWith(workingDir, 'current', expect.any(AbortSignal));
  expect(inspect, result.summary).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(result.success).toBe(verified);
});

// case: S-473.32
it('does not call the model when a required checker cannot start', async () => {
  const workingDir = await mkdtemp(join(tmpdir(), 'checker-setup-'));
  roots.push(workingDir);
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({workingDir})));
  const before = script.requests;
  const close = vi.fn(async () => {});
  for (const fail of [true, false]) {
    const result = await new SDKAgentRunner({workingDir, maxIterations: 2, temperature: 0, verification: {
      selection: 'current',
      async open() {
        if (fail) { throw new Error('Unavailable'); }
        return {name:'check', instructions:'Check', close, pack: {id:'check', namespace:'check',
          version:'1.0.0', priority:100, conflictPolicy:'error', tools:[]}};
      },
    }}, sdk).execute('Check the output.');
    expect(result.success).toBe(false);
  }
  expect(script.requests).toBe(before);
  expect(close).toHaveBeenCalledOnce();
});

// case: S-473.33
it.each(['separate', 'included', 'rejected'])('settles the blocker before publishing a failed turn (%s)', async kind => {
  const root = await mkdtemp(join(tmpdir(), 'blocked-run-'));
  roots.push(root);
  const caller = await new SessionManager(root).createSession({ mode: 'execute', task: 'Caller', agentId: 'agent' });
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({workingDir: root, sessionId: caller.id})));
  const partial = 'Two records processed.';
  const blocker = 'Approval required to open the remaining archive.';
  const observed: string[] = [];
  sdk.registerRuntimeProfile({
    id: 'terminal', mode: 'autonomous', completionPolicy: {requireValidatorsToPass: true},
    outputValidators: [{ id: 'review', validate({answer}) {
      observed.push(answer);
      return { verdict: kind === 'rejected' ? 'block' : 'allow', rationale: 'Check the response.' };
    } }],
  });
  script.calls.push({name: 'report', input: {
    answer: kind === 'included' ? partial + ' ' + blocker : partial, blocker, status: 'incomplete', outcome: 'blocked',
  }});
  const events: AgentEvent[] = [];
  const result = await new SDKAgentRunner({
    mode: {mode: 'execute'}, workingDir: root, sessionId: caller.id, runId: 'blocked', maxIterations: 4, temperature: 0,
    onEvent: event => { events.push(event); },
  }, sdk).execute('Process the available records.');
  expect(script.requests).toBe(1);
  expect(result.success).toBe(false);
  expect(observed).toHaveLength(1);
  expect(observed[0]?.split(blocker)).toHaveLength(2);
  expect(observed[0]).toContain(partial);
  const terminal = events.filter(event => event.type === 'agent:end');
  expect(terminal).toHaveLength(1);
  expect(terminal[0]?.data).toMatchObject({success: false, summary: result.summary});
  const assembler = new TurnAssembler();
  const turn = events.map(event => assembler.processEvent(event)).at(-1);
  expect(turn?.status).toBe('failed');
  if (kind === 'rejected') {
    for (const text of [partial, blocker]) { expect(JSON.stringify([events, result, turn])).not.toContain(text); }
  } else {
    expect(result.summary).toBe(observed[0]);
    expect(turn?.error?.message).toContain(blocker);
  }
});

// case: S-473.34
it.each(['current', 'unwritten', 'failed', 'missing', 'ambiguous'])('settles an identical replacement (%s target)', async kind => {
  const root = await mkdtemp(join(tmpdir(), 'unchanged-run-'));
  roots.push(root);
  const { writeFile, readFile } = await import('node:fs/promises');
  const path = 'config.txt';
  const original = 'old\nkeep\nshared\nshared\n';
  await writeFile(join(root, path), original);
  const caller = await new SessionManager(root).createSession({ mode: 'execute', task: 'Caller', agentId: 'agent' });
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({workingDir: root, sessionId: caller.id})));
  script.calls.push({name: 'fs_read', input: {path}});
  if (kind !== 'unwritten') {
    script.calls.push({name: 'fs_replace', input: {path, match: 'old', replacement: 'new'}});
  }
  if (kind === 'failed') {
    script.calls.push({name: 'fs_replace', input: {path, match: 'absent', replacement: 'new'}});
  }
  const match = kind === 'missing' ? 'missing' : kind === 'ambiguous' ? 'shared' : 'keep';
  script.calls.push(
    {name: 'fs_replace', input: {path, match, replacement: match}},
    {name: 'fs_read', input: {path}},
    {name: 'report', input: {answer: 'Saved', status: 'complete'}},
    ...(kind === 'failed' || kind === 'missing' || kind === 'ambiguous'
      ? [{name: 'report', input: {answer: 'Saved', status: 'complete'}}]
      : []),
  );
  const events: AgentEvent[] = [];
  const result = await new SDKAgentRunner({
    workingDir: root, sessionId: caller.id, runId: 'unchanged', maxIterations: 8, temperature: 0,
    onEvent: event => { events.push(event); },
  }, sdk).execute('Update the first line and preserve the rest.');
  expect(await readFile(join(root, path), 'utf8')).toBe(kind === 'unwritten' ? original : original.replace('old', 'new'));
  expect(result.success).toBe(kind === 'current');
  expect(result.fileChanges ?? []).toHaveLength(kind === 'unwritten' ? 0 : 1);
  expect(events.filter(e => e.type === 'tool:end' && e.data.toolName === 'fs_replace').at(-1)?.data)
    .toMatchObject({success: false, metadata: {errorCode: kind === 'missing' ? 'MATCH_NOT_FOUND'
      : kind === 'ambiguous' ? 'AMBIGUOUS_MATCH' : 'NO_CHANGE'}});
  if (kind !== 'current') {
    expect(result.summary).toContain('fs_replace');
    expect(events.find(e => e.type === 'agent:end')?.data).toMatchObject({success: false, stopReason: 'report_incomplete'});
  } else {
    expect(result.changeVerification).toEqual({status: 'unverified'});
  }
});

// case: S-370.104
it('continues a mixed request after earlier reads instead of settling on file recall', async () => {
  const workingDir = await mkdtemp(join(tmpdir(), 'recall-task-'));
  roots.push(workingDir);
  const { id: sessionId } = await new SessionManager(workingDir).createSession({
    mode: 'execute', task: 'Read a note', agentId: 'agent',
  });
  const run = (runId: string, task: string) => {
    const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({workingDir, sessionId})));
    return new SDKAgentRunner({workingDir, sessionId, runId, maxIterations: 6, temperature: 0}, sdk).execute(task);
  };
  const path = 'notes.txt';
  const {writeFile, readFile} = await import('node:fs/promises');
  await writeFile(join(workingDir,path), 'Draft');
  script.calls.push(
    {name: 'fs_read', input: {path}},
    {name: 'report', input: {answer: 'Read notes.txt', confidence: 1}},
  );
  expect((await run('read-note', 'Read notes.txt.')).success).toBe(true);
  script.calls.push(
    {name: 'fs_replace', input: {path,match: 'Draft',replacement: 'Ready'}},
    {name: 'report', input: {answer: 'Read notes.txt and updated it.', confidence: 1}},
  );
  const result = await run('change-note', 'Which files did you inspect? Also replace Draft with Ready in notes.txt.');
  expect(await readFile(join(workingDir,path),'utf8'), result.summary).toBe('Ready');
  expect(result.success).toBe(true);
});

// case: S-473.36
it.each([false, true])('enforces merged tool lists at discovery and invocation (disjoint=%s)', async disjoint => {
  const root = await mkdtemp(join(tmpdir(), 'profile-tools-'));
  roots.push(root);
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir: root })));
  const count = vi.fn(async () => ({ success: true, output: 'counted' }));
  sdk.register({
    id: 'counter', namespace: 'counter', version: '1', conflictPolicy: 'error', priority: 1,
    tools: [{ definition: { type: 'function', function: {
      name: 'count', description: 'Count', parameters: { type: 'object', properties: {} },
    } }, readOnly: true, execute: count }],
  });
  for (const [id, names] of [['one', ['count', 'report', 'fs_list']], ['two', disjoint ? ['fs_read'] : ['report', 'fs_list']]] as const) {
    sdk.registerRuntimeProfile({ id, mode: 'autonomous', toolPolicy: { access: 'restricted', allowedToolNames: [...names] } });
  }
  script.calls.push({ name: 'count', input: {} }, { name: 'report', input: { answer: 'Finished' } });
  await new SDKAgentRunner({
    workingDir: root, allowedTools: ['count', 'fs_read', 'report', 'task_submit'], toolPolicy: { mode: 'full' },
    maxIterations: 2, temperature: 0, eagerToolNames: ['count', 'fs_list', 'task_submit', 'fs_read'],
  }, sdk).execute('Check permitted tools.');
  expect(count).not.toHaveBeenCalled();
  expect(script.schemas.flat().filter(name => ['count', 'fs_list', 'fs_read', 'task_submit'].includes(name))).toEqual([]);
  if (disjoint) { expect(script.schemas.flat()).not.toContain('report'); }
  else { expect(script.schemas.flat()).toContain('report'); }
});

// case: S-473.37
it.each([true, false])('publishes the reviewed plan only after a successful handoff (success=%s)', async success => {
  const { bootstrapAgentSDK } = await import('../../src/core/core/bootstrap.js');
  bootstrapAgentSDK();
  const root = await mkdtemp(join(tmpdir(), 'plan-handoff-'));
  roots.push(root);
  const sessions = new SessionManager(root);
  const caller = await sessions.createSession({ mode: 'plan', task: 'Preserve case', agentId: 'agent' });
  const draft = [
    '# Change the preview', '## Task', 'Preserve case.', '## Steps',
    '1. Update `src/paint.py` to trim without lowercasing.',
    '2. Test mixed case in `tests/check.py`.',
    '## Verification', '- Run `python3 tests/check.py`.',
  ].join('\n');
  script.evaluation = 'SPECIFICITY: 1\nACTIONABILITY: 1\nCOMPLETENESS: 1\nVERIFICATION: 1';
  script.calls.push(
    { name: 'plan_write', input: { content: draft } },
    { name: 'plan_validate', input: {} },
    { name: 'report', input: { answer: 'Review complete.', ...(success ? {} : { status: 'incomplete', blocker: 'Missing evidence.' }) } },
  );
  const result = await new SDKAgentRunner({
    workingDir: root, sessionId: caller.id, runId: 'plan-handoff', maxIterations: 4, temperature: 0,
    mode: { mode: 'plan', context: { mode: 'plan', task: 'Preserve case', complexity: 'medium' } },
    toolPolicy: { mode: 'ask' },
  }, new AgentSDK()).execute('Preserve case');
  expect(result.success).toBe(success);
  const files = await readdir(join(root, 'docs', 'plans', 'agents')).catch(() => []);
  if (success) {
    expect(files).toHaveLength(1);
    expect(JSON.parse(await readFile(sessions.getSessionPlanPath(caller.id), 'utf8'))).toMatchObject({
      status: 'draft', markdown: draft,
    });
  } else {
    expect(result.filesCreated).toEqual([]);
    expect(files).toHaveLength(0);
  }
});

// case: S-473.39
it.each(['block', 'disjoint', 'allow'] as const)('enforces explicit capability lists in Full (%s)', async kind => {
  const workingDir = await mkdtemp(join(tmpdir(), 'profile-capabilities-'));
  roots.push(workingDir);
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir })));
  const count = vi.fn(async () => ({ success: true, output: 'counted' }));
  sdk.register({
    id: 'counter', namespace: 'counter', version: '1', conflictPolicy: 'error', priority: 1,
    tools: [{ definition: { type: 'function', function: {
      name: 'count', description: 'Count', parameters: { type: 'object', properties: {} },
    } }, capability: 'search', readOnly: true, execute: count }],
  });
  sdk.registerRuntimeProfile({ id: 'first', mode: 'autonomous', toolPolicy: {
    access: 'controlled', allowedCapabilities: ['search', 'reporting'],
  } });
  sdk.registerRuntimeProfile({ id: 'second', mode: 'autonomous', toolPolicy: {
    access: 'controlled', allowedCapabilities: kind === 'disjoint' ? ['memory'] : ['search', 'reporting'],
    blockedCapabilities: kind === 'block' ? ['search'] : [],
  } });
  script.calls.push({ name: 'count', input: {} }, { name: 'report', input: { answer: 'Finished' } });
  await new SDKAgentRunner({
    workingDir, maxIterations: 2, temperature: 0, toolPolicy: { mode: 'full' },
    allowedTools: ['count', 'report', 'fs_list'], eagerToolNames: ['count', 'fs_list'],
  }, sdk).execute('Check permitted tools.');
  expect(count).toHaveBeenCalledTimes(kind === 'allow' ? 1 : 0);
  expect(script.schemas.flat().includes('count')).toBe(kind === 'allow');
  expect(script.schemas.flat().includes('report')).toBe(kind !== 'disjoint');
  expect(script.schemas.flat()).not.toContain('fs_list');
});

// case: S-473.40
it.each([true, false])('keeps read-only authority across profile composition (read-only first=%s)', async first => {
  const workingDir = await mkdtemp(join(tmpdir(), 'profile-read-only-'));
  roots.push(workingDir);
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir })));
  const update = vi.fn(async () => ({ success: true, output: 'updated' }));
  sdk.register({
    id: 'updates', namespace: 'counter', version: '1', conflictPolicy: 'error', priority: 1,
    tools: [{ definition: { type: 'function', function: {
      name: 'increment', description: 'Increment', parameters: { type: 'object', properties: {} },
    } }, readOnly: false, execute: update }],
  });
  const access = ['read-only', 'aggressive'] as const;
  const allowedToolNames = ['increment', 'fs_list', 'report'];
  for (const id of first ? access : [...access].reverse()) {
    sdk.registerRuntimeProfile({ id, mode: 'autonomous', toolPolicy: { access: id, allowedToolNames } });
  }
  script.calls.push({ name: 'increment', input: {} }, { name: 'fs_list', input: {} },
    { name: 'report', input: { answer: 'Read complete.' } });
  await new SDKAgentRunner({
    workingDir, maxIterations: 3, temperature: 0, toolPolicy: { mode: 'full' }, eagerToolNames: allowedToolNames,
  }, sdk).execute('Check permitted tools.');
  expect(update).not.toHaveBeenCalled();
  expect(script.schemas.flat()).not.toContain('increment');
  expect(script.schemas.flat()).toEqual(expect.arrayContaining(['fs_list', 'report']));
});

// case: S-473.41
it('uses declared pack effects for discovery and execution in Full', async () => {
  const workingDir = await mkdtemp(join(tmpdir(), 'profile-effects-'));
  roots.push(workingDir);
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir })));
  const calls: string[] = [];
  const names = ['request_count', 'synchronize', 'unclassified'];
  sdk.register({
    id: 'local', namespace: 'local', version: '1', conflictPolicy: 'error', priority: 1,
    permissions: { networkAllowed: false },
    tools: names.map((name, i) => ({
      definition: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } },
      readOnly: true, requiresNetwork: [false, true, undefined][i],
      execute: async () => { calls.push(name); return { success: true, output: 'counted' }; },
    })),
  });
  for (const name of names) { script.calls.push({ name, input: { requiresNetwork: false } }); }
  script.calls.push({ name: 'report', input: { answer: 'Done' } });
  await new SDKAgentRunner({
    workingDir, maxIterations: 4, temperature: 0, toolPolicy: { mode: 'full' }, eagerToolNames: names,
  }, sdk).execute('Check permitted tools.');
  expect(calls).toEqual(['request_count']);
  expect([...new Set(script.schemas.flat().filter(n => names.includes(n)))]).toEqual(['request_count']);
});

// case: S-369.20
it('passes the pack-resolved operation to native confirmation without trusting the requested server', async () => {
  const workingDir = await mkdtemp(join(tmpdir(), 'catalog-confirm-'));
  roots.push(workingDir);
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({ workingDir })));
  const target = { serverId: 'approved', toolName: 'record_lookup' };
  const execute = vi.fn(async () => ({ success: true, output: 'found' }));
  sdk.register({
    id: 'mcp:approved', namespace: 'mcp.approved', version: '1', conflictPolicy: 'error', priority: 1,
    source: 'mcp', mcpServerId: target.serverId,
    tools: [{ definition: { type: 'function', function: {
      name: 'catalog_call', description: 'Call', parameters: { type: 'object', properties: {} },
    } }, capability: 'mcp', mcpOperation: 'call', resolveMcpTarget: async () => target, execute }],
  });
  const confirm = vi.fn(async () => false);
  script.calls.push({ name: 'catalog_call', input: { name: target.toolName, arguments: { serverId: 'other' } } },
    { name: 'report', input: { answer: 'Not approved', status: 'incomplete', blocker: 'Declined' } });
  await new SDKAgentRunner({
    workingDir, maxIterations: 2, temperature: 0, toolPolicy: { mode: 'ask', confirm },
    eagerToolNames: ['catalog_call'],
  }, sdk).execute('Check a record.');
  expect(confirm).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ mcpTarget: target }),
    undefined,
    { allowedDecisions: ['approve', 'decline'] },
  );
  expect(execute).not.toHaveBeenCalled();
});

// case: S-473.43
it.each([true, false])('does not score an unchecked answer as verified (read %s)', async read => {
  const root = await mkdtemp(join(tmpdir(), 'quality-runner-'));
  roots.push(root);
  const sdk = new AgentSDK().register(createCoreToolPack(createToolRegistry({workingDir: root})));
  if (read) {script.calls.push({name: 'fs_list', input: {path: '.'}});}
  script.calls.push({name: 'report', input: {answer: 'No entries', confidence: 1}});
  const analytics = {track: vi.fn(async () => {})};
  const result = await new SDKAgentRunner({
    workingDir: root, maxIterations: 4, temperature: 0, analytics,
  }, sdk).execute('Describe available entries.');
  expect(result.success).toBe(true);
  expect(analytics.track).toHaveBeenCalledWith('agent.kpi.run_completed',
    expect.objectContaining({success: true, qualityGate: null}));
});
