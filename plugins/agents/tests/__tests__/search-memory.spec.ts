import { expect, it } from 'vitest';
import { FactSheetMiddleware } from '../../src/core/middleware/builtin/factsheet-middleware.js';
import { makeLLMCtx, makeRunCtx, makeToolExecCtx } from '../../src/sdk/testing.js';
import type { ToolExecCtx } from '../../src/sdk/index.js';

// case: S-370.31
it('records search scope without counting output lines or retaining result bodies', () => {
  const run = makeRunCtx({iteration: 1});
  const memory = new FactSheetMiddleware({summarizationInterval: 0});
  const record = (toolName: ToolExecCtx['toolName'], input: Record<string, unknown>, success = true) => {
    memory.afterToolExec(makeToolExecCtx(run, {toolName, input}), {
      success, toolCallId: 'search', output: 'Found 2 results\nfile.ts:1\n  confidential body\nfile.ts:2\n  more content',
    });
  };
  const rendered = () => memory.beforeLLMCall(makeLLMCtx(run))?.messages?.map(m => m.content).join('\n') ?? '';
  record('grep_search', {pattern: 'Widget', directory: 'src', filePattern: '*.ts'});
  record('grep_search', {pattern: 'Widget', directory: 'src', filePattern: '*.ts'});
  record('grep_search', {pattern: 'Widget', directory: 'tests', filePattern: '*.ts'});
  record('grep_search', {pattern: 'Widget', directory: 'src', filePattern: '*.go'});
  record('grep_search', {pattern: 'Widget', directory: 'src', filePattern: '*.ts', mode: 'literal'});
  record('glob_search', {pattern: '*.go', directory: 'tools'});
  record('glob_search', {pattern: 'failed-only'}, false);
  const text = rendered();
  expect(text).toContain('Widget');
  expect(text).toContain('src');
  expect(text).toContain('*.ts');
  expect(text).toContain('*.go');
  expect(text).toContain('tools');
  expect(text).toContain('directory="tests"');
  expect(text).toContain('mode="literal"');
  expect(text.match(/Widget/g)).toHaveLength(4);
  expect(text).not.toMatch(/~\d+ (matches|files)/);
  expect(text).not.toContain('confidential body');
  expect(text).not.toContain('failed-only');
});

// case: S-370.31
it('redacts credentials in search patterns before storing them', () => {
  const run = makeRunCtx();
  const memory = new FactSheetMiddleware({summarizationInterval: 0});
  const secret = 'sk-' + 'A'.repeat(32);
  memory.afterToolExec(makeToolExecCtx(run, {
    toolName: 'grep_search', input: {pattern: secret, directory: 'src'},
  }), {success: true, toolCallId: 'search', output: 'one result'});
  const text = memory.beforeLLMCall(makeLLMCtx(run))?.messages?.map(m => m.content).join('\n');
  expect(text).not.toContain(secret);
  expect(text).toContain('REDACTED');
});
