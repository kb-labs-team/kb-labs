import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMMessage } from '@kb-labs/sdk';
import { expect, it, vi } from 'vitest';
import { DEFAULT_FEATURE_FLAGS } from '../../src/contracts/control.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import { ContextFilterMiddleware } from '../../src/core/middleware/builtin/context-filter-middleware.js';
import { FactSheetMiddleware } from '../../src/core/middleware/builtin/factsheet-middleware.js';
import { SystemPromptBuilder } from '../../src/core/prompt/system-prompt-builder.js';
import { MiddlewarePipeline } from '../../src/core/middleware/pipeline.js';
import { makeLLMCtx, makeRunCtx, makeToolExecCtx } from '../../src/sdk/testing.js';
import {
  createFsPatchTool,
  createFsReadTool,
  createFsReplaceTool,
  createFsWriteTool,
} from '../../src/tools/tools/filesystem/filesystem.js';

const complete = vi.hoisted(() => vi.fn(async () => ({ content: 'Recap omitted all edits.' })));
vi.mock('@kb-labs/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@kb-labs/sdk')>(),
  useLLM: () => ({ complete }),
}));

// case: S-491.37
  // case: S-372.6
it('retains successful edits after recap drops the tool exchanges', async () => {
  const workingDir = mkdtempSync(join(tmpdir(), 'kb-edit-evidence-'));
  try {
    const secret = 'fixture-password-with-no-recognizable-prefix';
    const run = makeRunCtx({ iteration: 2, eventBus: createEventBus() });
    const pipeline = new MiddlewarePipeline([
      new ContextFilterMiddleware({ slidingWindowSize: 1, enableCompaction: true }),
      new FactSheetMiddleware({ summarizationInterval: 0 }),
    ], { featureFlags: DEFAULT_FEATURE_FLAGS });
    await pipeline.onStart(run);

    const file = 'settings.ts';
    const existing = 'identical.ts';
    writeFileSync(join(workingDir, existing), 'identical');
    const tools = { workingDir, filesRead: new Set<string>(), filesReadHash: new Map<string, string>() };
    const messages: LLMMessage[] = [
      { role: 'system', content: 'System instructions' },
      { role: 'user', content: run.task },
    ];
    const calls = [
      { tool: createFsWriteTool(tools), input: { path: file, content: `begin\npassword=${secret}\nend` }, success: true },
      { tool: createFsPatchTool(tools), input: { path: file, startLine: 3, endLine: 3, newContent: 'updated\nend' }, success: true },
      { tool: createFsReplaceTool(tools), input: { path: file, match: 'updated', replacement: 'checked' }, success: true },
      { tool: createFsReplaceTool(tools), input: { path: 'missing.ts', match: 'old', replacement: 'new' }, success: false },
      { tool: createFsWriteTool(tools), input: { path: existing, content: 'identical' }, success: true },
    ];
    for (const [index, { tool, input, success }] of calls.entries()) {
      const { name } = tool.definition.function;
      const id = `edit-${index}`;
      const result = await tool.executor(input);
      expect(result.success).toBe(success);
      const output = result.output ?? result.error ?? '';
      await pipeline.afterToolExec(makeToolExecCtx(run, { toolName: name, toolCallId: id, input }), {
        success: result.success, output, metadata: result.metadata, toolCallId: id,
      });
      messages.push(
        { role: 'assistant', content: '', toolCalls: [{ id, name, input }] },
        { role: 'tool', content: output, toolCallId: id },
      );
    }
    expect(readFileSync(join(workingDir, file), 'utf8')).toBe(`begin\npassword=${secret}\nchecked\nend`);
    messages.push({ role: 'assistant', content: 'Continue verification' });

    const patch = await pipeline.beforeLLMCall(makeLLMCtx(run, { messages }));
    expect(patch.messages?.some(msg => msg.content.includes('Recap omitted all edits.'))).toBe(true);
    expect(patch.messages?.some(msg => msg.role === 'tool' || msg.toolCalls?.length)).toBe(false);
    const system = patch.messages?.find(msg => msg.content.includes('# File edits recorded in this run'))?.content;
    expect(system).toContain('fs_write "settings.ts" — created, 3 lines');
    expect(system).toContain('fs_patch "settings.ts" — lines 3–3, 1 removed, 2 added');
    expect(system).toContain('fs_replace "settings.ts" — 1 replacement(s), first change at line 3');
    expect(system).not.toContain('Before reporting, inspect');
    const instructions = await new SystemPromptBuilder().build({workingDir, responseMode: 'auto', isSubAgent: false});
    expect(instructions).toMatch(/read-back confirms only the text written.*re-read only.*run relevant tests/i);
    for (const value of [secret, 'missing.ts', existing]) {
      expect(system).not.toContain(value);
    }

    const freshRun = makeRunCtx({ requestId: 'fresh-run' });
    await pipeline.onStart(freshRun);
    const fresh = await pipeline.beforeLLMCall(makeLLMCtx(freshRun));
    expect(fresh.messages?.some(msg => msg.content.includes(file))).toBeFalsy();
  } finally {
    rmSync(workingDir, { recursive: true, force: true });
  }
});

// case: S-491.37
  // case: S-372.6
it('bounds the edit record and redacts sensitive paths', async () => {
  const workingDir = mkdtempSync(join(tmpdir(), 'kb-edit-evidence-'));
  try {
    const run = makeRunCtx({ iteration: 1 });
    const facts = new FactSheetMiddleware({ summarizationInterval: 0 });
    await facts.onStart(run);

    const tool = createFsWriteTool({ workingDir });
    const syntheticToken = 'sk-' + 'A'.repeat(24);
    const paths = [
      ...Array.from({ length: 13 }, (_, index) => `file-${index}.ts`),
      `fixture-${syntheticToken}.txt`,
    ];
    for (const [index, path] of paths.entries()) {
      const input = { path, content: 'fixture' };
      const result = await tool.executor(input);
      expect(result.success).toBe(true);
      const id = `write-${index}`;
      facts.afterToolExec(makeToolExecCtx(run, { toolName: 'fs_write', toolCallId: id, input }), {
        success: result.success, output: result.output ?? '', metadata: result.metadata, toolCallId: id,
      });
    }

    const system = facts.beforeLLMCall(makeLLMCtx(run))?.messages?.find(message => message.content.includes('# File edits recorded in this run'))?.content;
    expect(system?.match(/^- fs_write /gm)).toHaveLength(12);
    expect(system).toContain('2 earlier edit(s) omitted.');
    expect(system).not.toContain('file-0.ts');
    expect(system).not.toContain('file-1.ts');
    expect(system).toContain('file-2.ts');
    expect(system).toContain('fixture-[REDACTED:openai-key].txt');
    expect(system).not.toContain(syntheticToken);
  } finally {
    rmSync(workingDir, { recursive: true, force: true });
  }
});

// case: S-491.40
it('protects existing files from accidental fragments and stale full rewrites', async () => {
  const workingDir = mkdtempSync(join(tmpdir(), 'write-guard-'));
  const path = 'feature_test.go';
  const file = join(workingDir, path);
  const old = 'package feature\nfunc TestExisting() {}\n';
  const fragment = '\nfunc TestAdded() {}\n';
  try {
    const tools = {workingDir, filesRead: new Set<string>(), filesReadHash: new Map<string, string>()};
    const write = createFsWriteTool(tools);
    const read = createFsReadTool(tools);
    expect((await write.executor({path, content: old})).success).toBe(true);
    const accident = await write.executor({path, content: fragment});
    expect(accident.success).toBe(false);
    expect(accident.error).toContain('fs_replace');
    expect(readFileSync(file, 'utf8')).toBe(old);
    tools.filesReadHash.clear();
    const update = {path, content: old + fragment, overwrite: true};
    expect((await write.executor(update)).error).toContain('fs_read');
    await read.executor({path});
    writeFileSync(file, old + '// concurrent');
    expect((await write.executor(update)).error).toContain('FILE_CHANGED_SINCE_READ');
    expect(readFileSync(file, 'utf8')).toBe(old + '// concurrent');
    await read.executor({path});
    expect((await write.executor(update)).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(update.content);
  } finally {rmSync(workingDir, {recursive: true, force: true});}
});

// case: S-491.46
it('requires a separate clear intent even after a current read and explicit overwrite', async () => {
  const workingDir = mkdtempSync(join(tmpdir(), 'clear-guard-'));
  const path = 'feature.go';
  const file = join(workingDir, path);
  const old = 'package feature\n'.repeat(726);
  try {
    const tools = {workingDir, filesRead: new Set<string>(), filesReadHash: new Map<string, string>()};
    const write = createFsWriteTool(tools);
    const read = createFsReadTool(tools);
    writeFileSync(file, old);
    await read.executor({path, limit: 2});
    const attempt = {path, overwrite: true, content: ''};
    for (const content of ['', ' \t\r\n', '\uFEFF']) {
      const result = await write.executor({...attempt, content});
      expect(result.success).toBe(false);
      expect(result.error).toContain('confirmClear');
      expect(result.metadata ?? {}).not.toHaveProperty('changeSnapshot');
      expect(readFileSync(file, 'utf8')).toBe(old);
    }
    expect((await write.executor({path, overwrite: true, confirmClear: true})).success).toBe(false);
    expect((await write.executor({...attempt, confirmClear: 'true'})).success).toBe(false);
    writeFileSync(file, old + '// concurrent');
    expect((await write.executor({...attempt, confirmClear: true})).error).toContain('FILE_CHANGED_SINCE_READ');
    expect(readFileSync(file, 'utf8')).toBe(old + '// concurrent');
    await read.executor({path});
    expect((await write.executor({...attempt, confirmClear: true})).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('');
    expect((await write.executor({path: 'empty.txt', content: ''})).success).toBe(true);
  } finally {rmSync(workingDir, {recursive: true, force: true});}
});

// case: S-491.65
it('protects existing files from fragment writes after a partial read', async () => {
  const workingDir = mkdtempSync(join(tmpdir(), 'fragment-guard-'));
  const path = 'feature.go';
  const file = join(workingDir, path);
  try {
    const tools = {workingDir, filesRead: new Set<string>(), filesReadHash: new Map<string, string>()};
    const write = createFsWriteTool(tools);
    const read = createFsReadTool(tools);
    for (const old of ['package feature\n'.repeat(726), 'я'.repeat(512)]) {
      writeFileSync(file, old);
      await read.executor({path, limit: 2});
      const attempt = {path, overwrite: true, content: '// fragment\n'.repeat(19)};
      const bytes = Buffer.byteLength(old);
      for (const expectedPreviousBytes of [undefined, true, String(bytes), bytes - 1]) {
        const result = await write.executor({...attempt, confirmClear: true, expectedPreviousBytes});
        expect(result.success).toBe(false);
        expect(result.error).toContain('fs_replace');
        expect(result.error).toContain(String(bytes));
        expect(result.error).toContain('228');
        expect(result.metadata ?? {}).not.toHaveProperty('changeSnapshot');
        expect(readFileSync(file, 'utf8')).toBe(old);
      }
      const intentional = {...attempt, expectedPreviousBytes: bytes};
      writeFileSync(file, old.replace(/^./, old.startsWith('я') ? 'ю' : 'P'));
      expect((await write.executor(intentional)).error).toContain('FILE_CHANGED_SINCE_READ');
      await read.executor({path});
      expect((await write.executor(intentional)).success).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe(attempt.content);
      expect((await write.executor({...attempt, content: 'short'})).success).toBe(true);
    }
  } finally {rmSync(workingDir, {recursive: true, force: true});}
});
