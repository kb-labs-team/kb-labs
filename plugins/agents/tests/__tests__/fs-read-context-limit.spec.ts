import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ToolContext } from '../../src/tools/types.js';
import { createFsPatchTool, createFsReadTool, createFsReplaceTool, createFsWriteTool } from '../../src/tools/tools/filesystem/filesystem.js';

const dirs: string[] = [];
function setup(content: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-read-limit-'));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'sample.txt'), content);
  return createFsReadTool({ workingDir: dir } as ToolContext);
}
afterEach(() => {
  for (const dir of dirs.splice(0)) { fs.rmSync(dir, { recursive: true, force: true }); }
});

describe('fs_read context limit', () => {
  // case: S-491.10
  it('reports only complete visible lines and resumes at the next line', async () => {
    const tool = setup(Array.from({ length: 500 }, (_, i) => `line-${i + 1}-` + 'x'.repeat(100)).join('\n'));
    const result = await tool.executor({ path: 'sample.txt', limit: 500 });
    expect(result.output!.length).toBeLessThanOrEqual(8000);
    const end = result.metadata?.readTo as number;
    expect(end).toBeGreaterThan(1);
    expect(end).toBeLessThan(500);
    expect(result.output).toContain(`Lines: 1-${end} of 500`);
    expect(result.output).toContain(`offset=${end + 1}`);
    expect(result.output).toMatch(new RegExp(`\\s${end}→line-${end}-x+(?:\\n|$)`));
    const next = await tool.executor({ path: 'sample.txt', offset: end + 1, limit: 2 });
    expect(next.metadata?.readTo).toBe(end + 2);
    expect(next.output).toContain(`line-${end + 1}-`);
  });

  // case: S-491.10
  it('marks an oversized line and permits moving to the following line', async () => {
    const tool = setup('x'.repeat(20000) + '\nnext');
    const result = await tool.executor({ path: 'sample.txt', limit: 1 });
    expect(result.output!.length).toBeLessThanOrEqual(8000);
    expect(result.metadata?.readTo).toBe(0);
    expect(result.output).toContain('offset=2');
    expect(result.output).toMatch(/too long|oversized|truncated/i);
    const next = await tool.executor({ path: 'sample.txt', offset: 2, limit: 1 });
    expect(next.metadata?.readTo).toBe(2);
    expect(next.output).toContain('next');
  });
});

// case: S-491.27
it('distinguishes a satisfied range from a capped page and an oversized file', async () => {
  const tool = setup(('x'.repeat(100) + '\n').repeat(500));
  const exact = await tool.executor({path: 'sample.txt', offset: 211, limit: 3});
  expect(exact.output).toContain('Range complete');
  expect(exact.output).toContain('offset=214');
  expect(exact.output).not.toMatch(/unread|partial read|read so far/i);
  const clipped = await tool.executor({path: 'sample.txt', offset: 211, limit: 200});
  expect(clipped.output).toContain('Output capped');
  expect(clipped.output).not.toContain('Range complete');
  const big = await setup('x'.repeat(500_001)).executor({path: 'sample.txt', limit: 2});
  expect(big.success).toBe(false);
  expect(big.error).toContain('grep_search');
  expect(big.error).not.toContain('Use fs_read');
});

// case: S-491.39
it('uses a literal anchor for a narrow read when earlier edits moved the declaration', async () => {
  const tool = setup(['prefix', 'prefix', 'prefix', 'func (t *T) Apply() {', ...Array(80).fill('body')].join('\n'));
  const read = (input: Record<string, unknown>) => tool.executor({path: 'sample.txt', ...input});
  const result = await read({anchor: '(t *T) Apply()'});
  expect(result.metadata).toMatchObject({readFrom: 4, readTo: 35, hasMore: true});
  expect(result.output).toContain('offset=36');
  expect(result.output).not.toContain('prefix');
  expect((await read({anchor: 'Apply()', limit: 2})).metadata?.readTo).toBe(5);
  for (const [input, suggestion] of [
    [{anchor: 'prefix'}, '1, 2, 3'], [{anchor: 'absent'}, 'grep_search'],
    [{anchor: 'Apply()', offset: 1}, 'offset'], [{anchor: 'a\nb'}, 'single line'],
  ] as const) {
    const error = await read(input);
    expect(error.success).toBe(false);
    expect(error.error).toContain(suggestion);
  }
  const long = await setup('first\nunique ' + 'y'.repeat(16000)).executor({path: 'sample.txt', anchor: 'unique'});
  expect(long.output!.length).toBeLessThanOrEqual(8000);
  expect(long.output).toContain('truncated preview');
});

// case: S-491.56
it('offers bounded declaration coordinates on a literal miss without returning source bodies', async () => {
  const tool = setup([
    'func runStepWithOptions() {}', 'func (r *Runner) runStep() { /* private body */ }',
    'type RunStepOptions struct{}', 'func runStepLater() {}', 'func unrelated() {}',
  ].join('\n'));
  const missed = await tool.executor({path: 'sample.txt', anchor: 'func (e *Executor) runStep'});
  expect(missed.success).toBe(false);
  expect(missed.error).toContain('runStep (offset=2)');
  expect(missed.error).not.toMatch(/private body|unrelated|Executor/);
  expect(missed.error?.match(/offset=/g)).toHaveLength(3);
  expect(missed.error?.match(/\w+ \(offset=\d+\)/g)?.[0]).toBe('runStep (offset=2)');
  const retry = await tool.executor({path: 'sample.txt', offset: 2, limit: 1});
  expect(retry.output).toContain('private body');
});

// case: S-491.61
it.each([
  ['one\ntwo\n', 2, 'LF'], ['one\r\ntwo\r\n', 2, 'CRLF'], ['one\ntwo', 2, 'no final newline'],
  ['one\ntwo\n\n', 3, 'LF'], ['', 0, 'empty'],
] as const)('reports logical text rows and preserves bytes for %j', async (content, rows, ending) => {
  const tool = setup(content);
  const dir = dirs.at(-1)!;
  const read = await tool.executor({path: 'sample.txt'});
  expect(read.success).toBe(true);
  expect(read.metadata).toMatchObject({totalLines: rows, readTo: rows, hasMore: false});
  expect(read.output?.match(/^ *\d+→/gm) ?? []).toHaveLength(rows);
  expect(read.output).toContain('end of file (' + ending + ')');
  if (rows) {
    const page = await tool.executor({path: 'sample.txt', offset: rows, limit: 1});
    expect(page.metadata).toMatchObject({readFrom: rows, readTo: rows, hasMore: false});
  }
  const created = await createFsWriteTool({workingDir: dir}).executor({path: 'out.txt', content});
  expect(created.metadata?.lines).toBe(rows);
  expect(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8')).toBe(content);
});

// case: S-473.27
it.each([
  ['one\ntwo\n', 'two', 'next', 2, 0, 'LF'],
  ['one\r\ntwo\r\n', 'two', 'next', 2, 0, 'CRLF'],
  ['one\ntwo', 'two', 'next', 2, 0, 'no final newline'],
  ['one\ntwo\n\n', 'two', 'next', 3, 0, 'LF'],
  ['one\n', 'one\n', '', 0, -1, 'empty'],
  ['one\none\n', 'one', 'a\nb', 4, 2, 'LF'],
] as const)('reports logical rows across all replacements in %j', async (input, match, replacement, rows, netChange, ending) => {
  const read = setup(input);
  const workingDir = dirs.at(-1)!;
  const pathArg = 'sample.txt';
  const edit = await createFsReplaceTool({workingDir}).executor({path: pathArg, match, replacement, replace_all: true});
  expect(edit.success).toBe(true);
  expect(edit.metadata).toMatchObject({totalLinesAfter: rows, netChange});
  expect(edit.output).toContain('end of file (' + ending + ')');
  expect((await read.executor({path: pathArg})).metadata?.totalLines).toBe(rows);
  expect(fs.readFileSync(path.join(workingDir, pathArg), 'utf8')).toBe(input.replaceAll(match, replacement));
});

// case: S-473.27
it('reports logical totals for line patches including the empty result', async () => {
  const read = setup('old\n');
  const patch = createFsPatchTool({workingDir: dirs.at(-1)!});
  for (const [newContent, rows, ending] of [['new', 1, 'LF'], ['', 0, 'empty']] as const) {
    const result = await patch.executor({path: 'sample.txt', startLine: 1, endLine: 1, newContent});
    expect(result.metadata).toMatchObject({totalLinesBefore: 1, totalLinesAfter: rows, netChange: rows - 1});
    expect(result.output).toContain('end of file (' + ending + ')');
    expect((await read.executor({path: 'sample.txt'})).metadata?.totalLines).toBe(rows);
  }
});
