import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ILLM, LLMMessage } from '@kb-labs/sdk';
import { DEFAULT_FEATURE_FLAGS } from '../../src/contracts/index.js';
import { LoopContextImpl } from '../../src/core/core/loop-context.js';
import { ToolExecutor } from '../../src/core/core/tool-executor.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import { LinearExecutionLoop } from '../../src/core/execution/linear-execution-loop.js';
import { ContextFilterMiddleware } from '../../src/core/middleware/builtin/context-filter-middleware.js';
import { FactSheetMiddleware } from '../../src/core/middleware/builtin/factsheet-middleware.js';
import { ProgressMiddleware } from '../../src/core/middleware/builtin/progress-middleware.js';
import { MiddlewarePipeline } from '../../src/core/middleware/pipeline.js';
import { estimateRequestContext } from '../../src/core/planning/context-snapshot.js';
import { ToolManager } from '../../src/core/tools/tool-manager.js';
import { createFsReadTool } from '../../src/tools/tools/filesystem/filesystem.js';
import type { ToolContext } from '../../src/tools/types.js';
import { makeRunCtx } from '../../src/sdk/testing.js';

function provider() {
  const chatWithTools = vi.fn<NonNullable<ILLM['chatWithTools']>>()
    .mockResolvedValue({ content: 'ok', model: 'fixture', usage: { promptTokens: 0, completionTokens: 0 } });
  const llm: ILLM = {
    async complete() { throw new Error('Unexpected completion'); },
    async *stream() { throw new Error('Unexpected stream'); },
    chatWithTools,
  };
  return { llm, chatWithTools };
}

describe('agent model request context', () => {

  // case: S-370.102
  it('passes provider cutoff feedback through the full request pipeline without dispatch', async () => {
    const run = makeRunCtx({ eventBus: createEventBus(), maxIterations: 2 });
    const { llm, chatWithTools } = provider();
    const calls = [
      { id: 'write', name: 'fs_write', input: { path: 'example', content: 'partial' } },
      { id: 'draft', name: 'report', input: { answer: 'partial' } },
    ];
    chatWithTools.mockResolvedValueOnce({
      content: '', model: 'fixture', toolCalls: calls,
      usage: { promptTokens: 10, completionTokens: 20, providerUsage: { stopReason: 'max_tokens' } },
    });
    const pipeline = new MiddlewarePipeline([new ContextFilterMiddleware()], { featureFlags: DEFAULT_FEATURE_FLAGS });
    const loop = new LoopContextImpl(run, [{ role: 'user', content: run.task }], llm, pipeline,
      new ToolExecutor(new ToolManager(), [], []), () => {}, async () => null);
    const dispatch = vi.spyOn(loop, 'executeTools');
    await new LinearExecutionLoop().run(loop);
    expect(dispatch).not.toHaveBeenCalled();
    expect(chatWithTools).toHaveBeenCalledTimes(2);
    const request = chatWithTools.mock.calls[1]![0];
    expect(request.find(m => m.role === 'assistant')?.toolCalls).toEqual(calls);
    expect(request.filter(m => m.role === 'tool')).toEqual(calls.map(call => expect.objectContaining({
      toolCallId: call.id, metadata: { isError: true }, content: expect.stringContaining('not executed'),
    })));
  });

  // case: S-370.100
  it.each([
    [8000, 8000, true], [8001, 8000, true], [30000, 8000, false],
    [30001, 8000, true], [31000, 512, false], [32000, 512, true],
  ] as const)('projects a %i character result into %i characters, writable=%s', async (size, limit, writable) => {
    const root = mkdtempSync(join(tmpdir(), 'agent-preview-'));
    try {
      if (!writable) { writeFileSync(join(root, '.kb'), 'not a directory'); }
      const { llm, chatWithTools } = provider();
      const raw = 'START\n' + '🚀'.repeat(Math.floor((size - 12) / 2)) + 'x'.repeat(size % 2) + '\nFINAL';
      expect(raw.length).toBe(size);
      const manager = new ToolManager();
      const call = { id: 'opaque-id', name: 'diagnose', input: {} };
      manager.register({
        id: 'diagnostics', namespace: 'diagnostics', version: '1.0.0', priority: 1, conflictPolicy: 'error',
        tools: [{
          definition: { type: 'function', function: {
            name: call.name, description: 'Check output', parameters: { type: 'object', properties: {} },
          } },
          readOnly: true, execute: async () => ({ success: false, output: raw }),
        }],
      });
      const run = makeRunCtx({ sessionId: 'session-preview', eventBus: createEventBus() });
      const pipeline = new MiddlewarePipeline([new ContextFilterMiddleware({ maxOutputLength: limit })],
        { featureFlags: DEFAULT_FEATURE_FLAGS });
      const loop = new LoopContextImpl(run, [{ role: 'user', content: run.task },
        { role: 'assistant', content: '', toolCalls: [call] }], llm, pipeline,
        new ToolExecutor(manager, [], [], [], root), () => {}, async () => null);
      const [result] = await loop.executeTools([call]);
      expect(result).toMatchObject({ success: false, output: raw, toolCallId: call.id });
      await loop.callLLM();
      const message = chatWithTools.mock.lastCall![0].find(m => m.role === 'tool')!;
      expect(message).toMatchObject({ toolCallId: call.id, metadata: { isError: true } });
      const text = message.content;
      expect(text.length).toBeLessThanOrEqual(limit);
      expect(text).toContain('START');
      expect(text).toContain('FINAL');
      expect(Buffer.from(text).toString()).toBe(text);
      if (size <= limit) { expect(text).toBe(raw); }
      else { expect(text).toContain('[TRUNCATED:'); }
      if (writable && size > 30000) {
        const file = text.match(/\.kb\/agents\/sessions\/session-preview\/tool-outputs\/[\w-]+\.txt/)?.[0];
        expect(file).toBeDefined();
        expect(readFileSync(join(root, file!), 'utf8')).toBe(raw);
        const read = createFsReadTool({ workingDir: root } as ToolContext);
        const tail = await read.executor({ path: file, offset: 3, limit: 1 });
        expect(tail).toMatchObject({ success: true, output: expect.stringContaining('FINAL') });
      } else {
        expect(text).not.toContain('tool-outputs/');
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // case: S-373.8
  it('sends filtered history with status and final-iteration guidance', async () => {
    const task = 'Inspect the readme';
    const run = makeRunCtx({ task, eventBus: createEventBus(), iteration: 3, maxIterations: 3 });
    const { llm, chatWithTools } = provider();
    const toolCall = { id: 'keep', name: 'fs_read', input: { path: 'README.md' } };
    const messages: LLMMessage[] = [
      { role: 'system', content: 'Project rules' },
      { role: 'user', content: task },
      { role: 'assistant', content: '', toolCalls: [{ id: 'drop', name: 'fs_read', input: { path: 'old.txt' } }] },
      { role: 'tool', content: 'Old file data', toolCallId: 'drop' },
      { role: 'assistant', content: '', toolCalls: [toolCall] },
      { role: 'tool', content: 'Readme contents', toolCallId: toolCall.id },
    ];
    const pipeline = new MiddlewarePipeline([
      new ContextFilterMiddleware({ slidingWindowSize: 1 }),
      new FactSheetMiddleware({ summarizationInterval: 0 }),
      new ProgressMiddleware(),
    ], { featureFlags: DEFAULT_FEATURE_FLAGS });
    const loop = new LoopContextImpl(run, messages, llm, pipeline, new ToolExecutor(new ToolManager(), [], []),
      () => {}, async () => null);

    await loop.callLLM();

    const [request, options] = chatWithTools.mock.lastCall!;
    expect(request.filter(message => message.role !== 'system').slice(0, -1)).toEqual([
      { role: 'user', content: task },
      { role: 'assistant', content: '', toolCalls: [toolCall] },
      { role: 'tool', content: 'Readme contents', toolCallId: toolCall.id },
    ]);
    expect(request.some(message => message.content.includes('# Status Block'))).toBe(true);
    expect(request.filter(message => message.role === 'system').map(message => message.content)).toEqual([
      'Project rules',
      expect.stringContaining('1 earlier iteration(s) removed'),
      expect.stringContaining('FINAL ITERATION'),
    ]);
    expect(options.toolChoice).toEqual({ type: 'function', function: { name: 'report' } });
    expect(messages.some(message => message.toolCallId === 'drop')).toBe(true);
  });

  // case: S-491.5
  // case: S-367.10
  // case: S-367.1
  it('delivers full nested rules before releasing the file operation and keeps the current version in context', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-request-context-'));
    try {
      mkdirSync(join(root, 'src'));
      const instructionFile = join(root, 'src', 'AGENTS.md');
      const instructions = 'Use the shared test fixtures.\n'.repeat(1_100) + 'Full nested rule marker';
      writeFileSync(instructionFile, instructions);
      const { llm, chatWithTools } = provider();
      const manager = new ToolManager();
      const readFile = vi.fn(async () => ({ success: true, output: 'Example file' }));
      manager.register({
        id: 'files', namespace: 'files', version: '1.0.0', priority: 1, conflictPolicy: 'error',
        tools: [{
          definition: { type: 'function', function: {
            name: 'fs_read',
            description: 'Read a file',
            parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          } },
          readOnly: true, execute: readFile,
        }],
      });
      const pipeline = new MiddlewarePipeline([
        new ContextFilterMiddleware({ slidingWindowSize: 1, maxOutputLength: 100 }),
      ], { featureFlags: DEFAULT_FEATURE_FLAGS });
      const task = 'Inspect src/example.ts';
      const run = makeRunCtx({ task, eventBus: createEventBus() });
      const executor = new ToolExecutor(manager, [], [], [], root);
      const loop = new LoopContextImpl(run, [{ role: 'user', content: task }], llm, pipeline, executor,
        () => {}, async () => null);
      const attemptRead = async (id: string) => {
        const call = { id, name: 'fs_read', input: { path: 'src/example.ts' } };
        loop.appendMessage({ role: 'assistant', content: '', toolCalls: [call] });
        const [result] = await loop.executeTools([call]);
        return result;
      };

      expect(await attemptRead('discover')).toMatchObject({
        success: false, output: expect.stringMatching(/retry fs_read.*src\/AGENTS.md/i),
      });
      chatWithTools.mockRejectedValueOnce(new Error('Fixture provider unavailable'));
      await expect(loop.callLLM()).rejects.toThrow('Fixture provider unavailable');
      expect(await attemptRead('before-delivery')).toMatchObject({ success: false });
      expect(readFile).not.toHaveBeenCalled();

      await loop.callLLM();
      const [request] = chatWithTools.mock.lastCall!;
      expect(request.find(item => item.toolCallId === 'before-delivery')?.metadata?.isError).toBe(true);
      expect(request).toContainEqual(expect.objectContaining({
        role: 'system', content: expect.stringContaining('--- src/AGENTS.md ---\n' + instructions),
      }));
      expect(request.find(message => message.toolCallId === 'before-delivery')?.content).not.toContain('Full nested rule marker');
      expect(estimateRequestContext({ messages: request, tools: [] }).sources).toContainEqual(
        expect.objectContaining({ kind: 'instructions', name: 'src/AGENTS.md' }),
      );
      expect(await attemptRead('read')).toMatchObject({ success: true });

      await loop.callLLM();
      const [retainedRequest] = chatWithTools.mock.lastCall!;
      expect(retainedRequest.some(message => message.toolCallId === 'before-delivery')).toBe(false);
      expect(retainedRequest.some(message => message.role === 'system' && message.content.includes(instructions))).toBe(true);

      writeFileSync(instructionFile, 'Updated nested rule');
      expect(await attemptRead('rediscover')).toMatchObject({ success: false });
      await loop.callLLM();
      const [updatedRequest] = chatWithTools.mock.lastCall!;
      expect(updatedRequest.some(message => message.role === 'system' && message.content.includes('Updated nested rule'))).toBe(true);
      expect(updatedRequest.some(message => message.content.includes('Full nested rule marker'))).toBe(false);
      expect(await attemptRead('read-updated')).toMatchObject({ success: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// case: S-370.75
it('keeps prior tool usage out of system instructions and before live corrections', async () => {
  const {SystemPromptBuilder} = await import('../../src/core/prompt/system-prompt-builder.js');
  const builder = new SystemPromptBuilder();
  const history: LLMMessage[] = [
    {role: 'user', content: 'Keep my corrected region even after file changes.'},
    {role: 'assistant', content: 'OK'},
  ];
  const request: LLMMessage = {role: 'user', content: 'Acknowledge only. No tools.'};
  const context = (path: string) => builder.sessionMessages(history, request, [
    '# Evidence\nfs_read ' + path, 'stored decision', 'previous trace',
  ]);
  const messages = context('old.txt');
  expect(messages[0]).toMatchObject({role: 'user', metadata: {contextKind: 'session-evidence'}});
  expect(messages[0]?.content).toContain('old.txt');
  expect(messages[0]?.content).toContain('stored decision');
  expect(messages[0]?.content).toContain('previous trace');
  expect(messages.slice(1)).toEqual([...history, request]);
  expect(context('new.txt').slice(1)).toEqual(messages.slice(1));
  expect(builder.sessionMessages(history, request, ['', ''])).toEqual([...history, request]);
  const prompt = await builder.build({workingDir: tmpdir(), responseMode: 'auto', isSubAgent: false, sessionId: 'continued'});
  expect(prompt).toContain('explicit user overrides');
  expect(prompt).toContain('acknowledgement');
});
