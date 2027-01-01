import { createDefaultPromptContextSelector } from '../../src/runtime/default-prompt-context-selector.js';
import { createDefaultResponseRequirementsSelector } from '../../src/runtime/default-response-requirements-selector.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeEngine } from '../../src/runtime/index.js';
import { AgentSDK } from '../../src/sdk/sdk.js';
import { SessionArtifactStore } from '../../src/store/index.js';
import { describe, expect, it, vi } from 'vitest';
import { createKernelState } from '../../src/kernel/index.js';

const calls = vi.hoisted(() => ({ complete: vi.fn(), chatWithTools: vi.fn() }));
vi.mock('@kb-labs/sdk/hooks', () => ({ useLLM: () => calls }));

describe('first response preparation', () => {
  // case: S-364.20
  it('prepares arbitrary turns without auxiliary provider requests', async () => {
    const state = createKernelState({ sessionId: 'session', workingDir: '/tmp/project', mode: 'execute', task: 'Investigate the unexpected behavior in the service' });
    const requirements = await createDefaultResponseRequirementsSelector().select({ state, messages: [], task: 'Investigate the unexpected behavior in the service' });
    await createDefaultPromptContextSelector().select({ state, messages: [{ role: 'user', content: 'Investigate the unexpected behavior in the service' }], responseRequirements: requirements });
    expect(calls.chatWithTools).not.toHaveBeenCalled();
    expect(calls.complete).not.toHaveBeenCalled();
  });
  // case: S-364.20
  it('reuses requirements for direct-answer checks and prompt projection in the same turn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-selector-cache-'));
    try {
      const sdk = new AgentSDK();
      const select = vi.fn(async () => ({
        requirements: { allowsMemoryOnlyRecall: true, needsDirectToolEvidence: false,
          needsFileBackedClaims: false, allowsInference: true, maxUnsupportedClaims: 0 },
        rationale: 'Test',
      }));
      sdk.registerResponseRequirementsSelector({ id: 'test-selector', select });
      sdk.registerSessionRecallResolver({ id: 'lookup', resolve: () => null });
      const runtime = new RuntimeEngine(sdk, new SessionArtifactStore(dir));
      await runtime.loadOrCreateKernel({ sessionId: 'session', workingDir: dir, mode: 'execute', task: 'Investigate the unexpected behavior in the service' });
      await runtime.tryResolveDirectAnswer([]);
      await runtime.projectPrompt([]);
      expect(select).toHaveBeenCalledTimes(1);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  // case: S-364.20
  it('uses the registered prompt selector instead of overwriting it with the default', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-selector-precedence-'));
    try {
      const sdk = new AgentSDK();
      const select = vi.fn(async () => ({
        includeObjective: false, includeSessionRollup: false, includeConstraints: false,
        includeRoutingHints: false, includeCorrections: false, includeDecisions: false,
        includeEvidence: false, includePreviousRunToolUsage: false, includePreviousRunHandoff: false,
        includeWorkingSummary: false, includePendingActions: false, correctionWindow: 0,
        decisionWindow: 0, evidenceWindow: 0, toolUsageWindow: 0, pendingActionWindow: 0,
        rationale: 'Custom selection',
      }));
      sdk.registerPromptContextSelector({ id: 'custom', select });
      const runtime = new RuntimeEngine(sdk, new SessionArtifactStore(dir));
      await runtime.loadOrCreateKernel({ sessionId: 'session', workingDir: dir, mode: 'execute', task: 'Discuss the result' });
      const prompt = await runtime.projectPrompt([]);
      expect(select).toHaveBeenCalledOnce();
      expect(prompt).not.toContain('# Objective');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  // case: S-364.20
  it('preserves working context and evidence across follow-up wording', async () => {
    const state = createKernelState({ sessionId: 'session', workingDir: '/tmp/project', mode: 'assistant', task: 'Tell me more' });
    const selector = createDefaultPromptContextSelector();
    const requirements = await createDefaultResponseRequirementsSelector().select({ state, messages: [], task: 'Tell me more' });
    const ordinary = await selector.select({ state, messages: [{ role: 'user', content: 'Tell me more' }], responseRequirements: requirements });
    expect(ordinary.includeWorkingSummary).toBe(true);
    const recall = await selector.select({ state, messages: [{ role: 'user', content: 'Which files did you read?' }],
      responseRequirements: await createDefaultResponseRequirementsSelector().select({ state, messages: [], task: 'Which files did you read?' }) });
    expect(recall).toEqual(ordinary);
    expect(recall.includeEvidence).toBe(true);
  });
  // case: S-364.20
  it('uses custom response requirements when provided', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-requirements-precedence-'));
    try {
      const sdk = new AgentSDK();
      sdk.registerResponseRequirementsSelector({ id: 'custom', select: () => ({
        requirements: { allowsMemoryOnlyRecall: false, needsDirectToolEvidence: false,
          needsFileBackedClaims: false, allowsInference: true, maxUnsupportedClaims: 3 },
        rationale: 'Custom requirements',
      }) });
      const runtime = new RuntimeEngine(sdk, new SessionArtifactStore(dir));
      await runtime.loadOrCreateKernel({ sessionId: 'session', workingDir: dir, mode: 'execute', task: 'Explain architecture' });
      await runtime.projectPrompt([]);
      expect(runtime.getLastResponseRequirements()?.rationale).toBe('Custom requirements');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  // case: S-364.20
  it('respects a registered interpreter that declines persistence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-interpreter-precedence-'));
    try {
      const sdk = new AgentSDK();
      sdk.registerTurnInterpreter({ id: 'custom', supports: () => true, interpret: () => ({
        kind: 'follow_up', shouldPersist: false, confidence: 0.4, rationale: 'Custom interpretation',
      }) });
      const runtime = new RuntimeEngine(sdk, new SessionArtifactStore(dir));
      const state = await runtime.loadOrCreateKernel({ sessionId: 'session', workingDir: dir, mode: 'execute', task: 'From now on do not change files' });
      expect(state.memory.pendingActions).toHaveLength(0);
      expect(state.constraints).toHaveLength(0);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  // case: S-364.20
  it('compacts long sessions without a hidden model request on completion', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-rollup-latency-'));
    try {
      const store = new SessionArtifactStore(dir);
      const runtime = new RuntimeEngine(new AgentSDK(), store);
      await runtime.loadOrCreateKernel({ sessionId: 'session', workingDir: dir, mode: 'execute', task: 'Discuss the result' });
      vi.spyOn(store, 'countArtifactLines').mockImplementation(async (_id, name) => name === 'turns.jsonl' ? 8 : 0);
      await runtime.completeRun({ sessionId: 'session', mode: 'execute', summary: 'Completed' });
      expect(calls.complete).not.toHaveBeenCalled();
      expect(runtime.getKernel()?.rollup?.summary).toBeTruthy();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  // case: S-364.18
  it('does not persist kernel state for each streamed chunk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-stream-state-'));
    try {
      const store = new SessionArtifactStore(dir);
      const runtime = new RuntimeEngine(new AgentSDK(), store);
      await runtime.loadOrCreateKernel({ sessionId: 'session', workingDir: dir, mode: 'execute', task: 'hello' });
      const save = vi.spyOn(store, 'saveKernelState');
      await runtime.recordEvent({ type: 'llm:stream', agentId: 'agent', sessionId: 'session',
        timestamp: new Date().toISOString(), data: { chunk: 'Hello' } });
      expect(save).not.toHaveBeenCalled();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

// case: S-370.106
it('retains the active source requirement and decisions in mixed follow-ups', async () => {
  const state = createKernelState({sessionId:'history',workingDir:'/tmp/project',mode:'execute',task:'Review'});
  const selector = createDefaultResponseRequirementsSelector();
  const ordinary = await selector.select({state, messages: [], task:'Explain src/queue.ts'});
  expect(ordinary?.requirements.requiredFiles).toEqual(['src/queue.ts']);
  const task = 'Explain src/queue.ts and compare it with the previous run.';
  const messages = [{role: 'user' as const,content:task}];
  const mixed = await selector.select({state, messages, task});
  expect(mixed).toEqual(ordinary);
  const projection = await createDefaultPromptContextSelector().select({state,messages,responseRequirements:mixed});
  expect(projection).toMatchObject({
    includeEvidence:true, includeWorkingSummary:true, includeDecisions:true, includePreviousRunHandoff:true,
  });
});

// case: S-370.109
it.each([
  ['What is the current status?', 'Теперь расскажи только про второй вариант'],
  ['Discuss the draft.', 'Correction: use Mondays instead.'],
  ['Translate the next line. From now on, use Fridays.', 'Correction: use Mondays instead.'],
  ['Переведи слоган. Запомни код на экране.', 'Уточнение: нужен короткий вариант.'],
  ['From now on, use the metric system.', 'Do not round this value.'],
])('keeps first and resumed messages as user turns without inferring memory operations (%s)', async (first, next) => {
  const workingDir = await mkdtemp(join(tmpdir(), 'agent-user-history-'));
  try {
    const store = new SessionArtifactStore(workingDir);
    const turns = vi.spyOn(store, 'appendTurn');
    for (const task of [first, next]) {
      const runtime = new RuntimeEngine(new AgentSDK(), store);
      const state = await runtime.loadOrCreateKernel({ sessionId: 'session', workingDir, task });
      expect(state.currentTask).toBe(task);
      expect(state.constraints).toEqual([]);
      expect(state.memory.corrections).toEqual([]);
      expect(state.memory.pendingActions).toEqual([]);
    }
    expect(turns.mock.calls.map(([, turn]) => [turn.role, turn.content, turn.metadata])).toEqual([
      ['user', first, undefined], ['user', next, undefined],
    ]);
    expect(await store.countArtifactLines('session', 'turns.jsonl')).toBe(2);
    expect(calls.chatWithTools).not.toHaveBeenCalled();
    expect(calls.complete).not.toHaveBeenCalled();
  } finally { await rm(workingDir, { recursive: true, force: true }); }
});

// case: S-370.109
it('keeps a structured correction pending when the registered interpreter requires a commit', async () => {
  const workingDir = await mkdtemp(join(tmpdir(), 'agent-pending-correction-'));
  try {
    const store = new SessionArtifactStore(workingDir);
    const sdk = new AgentSDK();
    sdk.registerTurnInterpreter({ id: 'editor', supports: () => true, interpret: () => ({
      kind: 'correction', shouldPersist: true, persistenceKind: 'correction', content: 'New date',
      persistStrategy: 'explicit_commit', confidence: 1, rationale: 'Explicit editor action',
    }) });
    const runtime = new RuntimeEngine(sdk, store);
    const state = await runtime.loadOrCreateKernel({ sessionId: 'session', workingDir, task: 'Confirm' });
    expect(state.memory.pendingActions).toEqual([expect.objectContaining({ content: expect.stringContaining('New date') })]);
    expect(state.memory.corrections).toEqual([]);
  } finally { await rm(workingDir, { recursive: true, force: true }); }
});
