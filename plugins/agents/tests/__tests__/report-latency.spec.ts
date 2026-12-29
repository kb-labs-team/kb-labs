import { describe, expect, it, vi } from 'vitest';
import { createReportTool } from '../../src/tools/tools/interaction/reporting.js';
import { LinearExecutionLoop } from '../../src/core/execution/linear-execution-loop.js';
import { ContextMetaImpl } from '../../src/core/core/run-context.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import type { LoopContext, RunContext } from '../../src/sdk/index.js';

const mocks = vi.hoisted(() => ({ complete: vi.fn(async () => ({ content: '{}' })) }));
vi.mock('@kb-labs/sdk/hooks', () => ({ useLLM: () => ({ complete: mocks.complete }) }));

const ordinaryRequirements = {
  allowsMemoryOnlyRecall: true, needsDirectToolEvidence: false,
  needsFileBackedClaims: false, allowsInference: true, maxUnsupportedClaims: 1,
};

describe('report completion latency', () => {
  // case: S-364.24
  it('explains a read file without a second model call or loading tool logs', async () => {
    mocks.complete.mockClear();
    const loadToolRecords = vi.fn(async () => []);
    const report = createReportTool({
      workingDir: '/tmp', currentTask: 'Explain src/example.ts',
      sessionMemory: Object.assign({
        loadKernelState: async () => ({
          version: 1, sessionId: 'test', workingDir: '/tmp', mode: 'assistant' as const,
          currentTask: 'Explain src/example.ts', objective: 'Explain file', constraints: [],
          memory: { corrections: [], assumptions: [], decisions: [], openQuestions: [], pendingActions: [],
            evidence: [{ id: 'read', source: 'fs_read', toolName: 'fs_read', toolInputSummary: 'src/example.ts', summary: 'Read file', createdAt: new Date().toISOString() }] },
          childResults: [], updatedAt: new Date().toISOString(),
        }),
        recordConstraint: async () => { throw new Error('not used'); },
        recordCorrection: async () => { throw new Error('not used'); },
      }, { loadToolRecords }),
      responseRequirementsResolver: async () => ({
        requirements: { ...ordinaryRequirements, needsDirectToolEvidence: true, needsFileBackedClaims: true },
        rationale: 'File evidence required',
      }),
    });
    expect(await report.executor({ answer: 'src/example.ts exports a function.' })).toMatchObject({ success: true });
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(loadToolRecords).not.toHaveBeenCalled();
  });

  // case: S-364.20
  it.each([
    ['ping', 'pong'], ['Who are you?', 'I am the assistant.'],
    ['Кто ты?', 'Я помощник.'], ['Tell me a short story', 'Once there was a cat.'],
    ['What is the capital of France?', 'Paris.'],
  ])('does not use a model judge when evidence is not required: %s', async (task, answer) => {
    mocks.complete.mockClear();
    const resolve = vi.fn(async () => ({ requirements: ordinaryRequirements, rationale: 'No evidence required' }));
    const report = createReportTool({ workingDir: '/tmp', currentTask: task, responseRequirementsResolver: resolve });
    expect(await report.executor({ answer, confidence: 1 })).toMatchObject({ success: true });
    expect(resolve).toHaveBeenCalledOnce();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  // case: S-364.20
  it('blocks explicit file evidence requirements without evidence', async () => {
    mocks.complete.mockClear();
    const report = createReportTool({
      workingDir: '/tmp', currentTask: 'Explain project architecture',
      responseRequirementsResolver: async () => ({
        requirements: { ...ordinaryRequirements, allowsMemoryOnlyRecall: false,
          needsDirectToolEvidence: true, needsFileBackedClaims: true, allowsInference: false, maxUnsupportedClaims: 0 },
        rationale: 'File evidence required',
      }),
    });
    expect(await report.executor({ answer: 'The service routes requests.', confidence: 1 }))
      .toMatchObject({ success: false, metadata: { code: 'INSUFFICIENT_EVIDENCE' } });
  });

  // case: S-364.20
  it('validates a plain text answer through report without a second model call', async () => {
    const callLLM = vi.fn(async () => ({ content: 'Hello! How can I help?', toolCalls: [] }));
    const run: RunContext = {
      task: 'Hello', tier: 'medium', messages: [], tools: [{ name: 'report', description: 'Report', inputSchema: {} }], iteration: 0, maxIterations: 3,
      aborted: false, abortSignal: new AbortController().signal, requestId: 'test',
      meta: new ContextMetaImpl(), eventBus: createEventBus(), debug: false,
    };
    const executeTools = vi.fn(async (calls: { id: string }[]) => [
      { toolCallId: calls[0]!.id, success: true, output: '' },
    ]);
    const ctx: LoopContext = {
      run, callLLM, appendMessage: vi.fn(), executeTools,
      beforeIteration: async () => 'continue', afterIteration: async () => {},
      evaluateRun: async () => null,
    };
    const result = await new LinearExecutionLoop().run(ctx);
    expect(result).toMatchObject({ outcome: 'complete', result: { success: true, answer: 'Hello! How can I help?' } });
    expect(callLLM).toHaveBeenCalledOnce();
    expect(executeTools).toHaveBeenCalledWith([expect.objectContaining({ name: 'report' })]);
  });
});

// case: S-472.10
it('distinguishes guidance from workspace claims without waiving evidence requirements', async () => {
  const advice = { answer: 'Create packages/example.ts next.', outcome: 'guidance' };
  const report = createReportTool({ workingDir: '/tmp',
    responseRequirementsResolver: async () => ({ requirements: ordinaryRequirements, rationale: 'General advice' }),
  }).executor;
  expect(await report(advice)).toMatchObject({ success: true, metadata: { outcome: 'guidance' } });
  expect(await report({ ...advice, outcome: 'completed' })).toMatchObject({ success: false });
  expect(await report({ answer: 'Created packages/example.ts' })).toMatchObject({ success: false });
  const inspect = createReportTool({ workingDir: '/tmp', responseRequirementsResolver: async () => ({
    requirements: { ...ordinaryRequirements, needsFileBackedClaims: true }, rationale: 'Inspect the existing file',
  }) }).executor;
  expect(await inspect(advice)).toMatchObject({ success: false, metadata: { code: 'INSUFFICIENT_EVIDENCE' } });
});

// case: S-473.30
it('does not infer work from the vocabulary of a scoped answer', async () => {
  const report = createReportTool({ workingDir: '/tmp', currentTask: 'Show an example',
    responseRequirementsResolver: async () => ({ requirements: ordinaryRequirements, rationale: 'General advice' }),
  }).executor;
  for (const answer of ['Done', 'An example in lib/実験.rb', 'packages/a.ts']) {
    expect(await report({ answer })).toMatchObject({ success: true });
    expect(await report({ answer, outcome: 'completed' })).toMatchObject({ success: false });
    expect(await report({ answer, outputFiles: ['not-written'] })).toMatchObject({ success: false });
  }
});
