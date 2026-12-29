import { ToolInputNormalizer } from '../../src/core/tools/tool-input-normalizer.js';
import { makeToolExecCtx } from '../../src/sdk/testing.js';
import { describe, expect, it } from 'vitest';
import { ToolRegistry } from '../../src/tools/registry.js';
import { createFsReadTool } from '../../src/tools/tools/filesystem/filesystem.js';
import { ToolManager } from '../../src/core/tools/tool-manager.js';
import { RunToolLoading } from '../../src/core/core/run-tool-loading.js';

describe('tool input recovery', () => {
  function registry() {
    const context = { workingDir: process.cwd() };
    const tools = new ToolRegistry(context);
    tools.register(createFsReadTool(context));
    return tools;
  }

  // case: S-474.1
  it('identifies a numeric path as invalid', async () => {
    const result = await registry().execute('fs_read', { path: 42 });
    expect(result.success).toBe(false);
    expect(result).toMatchObject({ errorDetails: { code: 'INVALID_ARGUMENT' } });
    expect(result).toHaveProperty('error', expect.stringMatching(/path.*string/i));
  });

  // case: S-474.2
  it('asks for a missing path without a token-limit suggestion', async () => {
    const result = await registry().execute('fs_read', {});
    expect(result.output).toMatch(/path/i);
    expect(result.output).not.toContain('max_tokens');
  });

  // case: S-474.3
  it('suggests a broader query when no tools match', async () => {
    const manager = new ToolManager();
    new RunToolLoading(manager);
    const result = await manager.execute('tool_search', { query: 'zzzznomatchzzzz' });
    expect(result.success).toBe(true);
    const output = JSON.parse(String(result.output));
    expect(output).toMatchObject({ tools: [], totalMatches: 0 });
    expect(output.hint).toMatch(/broader|capability/i);
  });
});

// case: S-474.6
it('respects narrow reads on repeated requests without disabling the size cap', async () => {
  const context = { workingDir: process.cwd() };
  const registry = new ToolRegistry(context);
  registry.register(createFsReadTool(context));
  const normalizer = new ToolInputNormalizer(context);
  const read = (limit?: number) => normalizer.normalize('fs_read', {
    path: 'package.json', offset: 2, limit,
  }, makeToolExecCtx());
  for (let i = 0; i < 6; i++) {
    const result = await registry.execute('fs_read', read(3));
    expect(result.output).toContain('Lines: 2-4 of');
  }
  expect(Number(read().limit)).toBeGreaterThan(3);
  expect(read(2000).limit).toBe(1000);
});

// case: S-474.18
it('reads a short CSV in one call unless the caller limits rows', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const workingDir = await mkdtemp(join(tmpdir(), 'agent-csv-'));
  try {
    await writeFile(join(workingDir, 'input.csv'), 'b,2\na,1\n');
    const tools = new ToolRegistry({ workingDir });
    tools.register(createFsReadTool({ workingDir }));
    const normalizer = new ToolInputNormalizer({ workingDir });
    const read = (limit?: number) => tools.execute('fs_read', normalizer.normalize(
      'fs_read', { path: 'input.csv', limit }, makeToolExecCtx(),
    ));
    const whole = await read();
    expect(whole.output).toContain('a,1');
    expect(whole.output).toContain('end of file');
    const part = await read(1);
    expect(part.output).not.toContain('a,1');
    expect(part.output).toContain('offset=2');
  } finally { await rm(workingDir, { recursive: true, force: true }); }
});

// case: S-474.20
it.each([true, false])('keeps literal replacements and checks the written file (all=%s)', async all => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createFsReplaceTool } = await import('../../src/tools/tools/filesystem/filesystem.js');
  const workingDir = await mkdtemp(join(tmpdir(), 'agent-literal-'));
  try {
    const tools = new ToolRegistry({ workingDir });
    tools.register(createFsReplaceTool({ workingDir }));
    const replacement = "$& $$ $` $' DO_NOT_ECHO";
    const file = join(workingDir, 'source.txt');
    await writeFile(file, 'head\n' + (all ? 'old\nold' : 'old'));
    const result = await tools.execute('fs_replace', {path: 'source.txt', match: 'old', replacement, replace_all: all});
    expect(result.success).toBe(true);
    expect(await readFile(file, 'utf8')).toBe('head\n' + (all ? replacement + '\n' + replacement : replacement));
    expect(result.output).toContain('Read-back matched');
    expect(result.output).toContain('line 2');
    expect(result.output).not.toContain('DO_NOT_ECHO');
  } finally { await rm(workingDir, { recursive: true, force: true }); }
});

// case: S-474.24
it('reports bounded line locations for ambiguous matches and unique complete-line anchors', async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createFsReplaceTool } = await import('../../src/tools/tools/filesystem/filesystem.js');
  const workingDir = await mkdtemp(join(tmpdir(), 'agent-locations-'));
  try {
    const tools = new ToolRegistry({ workingDir });
    tools.register(createFsReplaceTool({ workingDir }));
    const file = join(workingDir, 'source.txt');
    const original = 'private head\nrepeat\nunique anchor\nrepeat\n' + 'repeat\n'.repeat(20);
    await writeFile(file, original);
    const replace = (match: string) => tools.execute('fs_replace', {
      path: 'source.txt', match, replacement: 'new',
    });
    const ambiguous = await replace('repeat');
    expect(ambiguous.error).toContain('lines 2, 4, 5');
    expect(ambiguous.errorDetails?.details?.occurrences).toBe(22);
    expect(ambiguous.errorDetails?.details?.startLines).toHaveLength(8);
    expect(ambiguous.error).not.toContain('private head');
    expect(ambiguous.error).not.toContain('repeat');
    const missing = await replace('unique anchor\nmissing text');
    expect(missing.error).toContain('line 3');
    expect(missing.error).not.toContain('unique anchor');
    const uncertain = await replace('repeat\nmissing text');
    expect(uncertain.error).not.toMatch(/anchor.*line \d+/i);
    expect(await readFile(file, 'utf8')).toBe(original);
  } finally { await rm(workingDir, { recursive: true, force: true }); }
});

// case: S-474.25
it('guides targeted reads without contradicting the context policy', () => {
  const schema = JSON.stringify(createFsReadTool({workingDir: '.'}).definition);
  expect(schema).toContain('offset and limit');
  expect(schema).toContain('continuation');
  expect(schema).not.toMatch(/prefer reading the whole file|partial reads waste/i);
});

// case: S-474.58
// case: S-474.35
it('locates whitespace-only differences without authorizing a fuzzy edit', async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createFsReplaceTool } = await import('../../src/tools/tools/filesystem/filesystem.js');
  const workingDir = await mkdtemp(join(tmpdir(), 'agent-whitespace-'));
  try {
    const tools = new ToolRegistry({workingDir});
    tools.register(createFsReplaceTool({workingDir}));
    const file = join(workingDir, 'source.txt');
    const original = 'private head\r\n\tunique value  \r\n\tsecond line\r\n';
    const replace = () => tools.execute('fs_replace', {
      path: 'source.txt', match: '  unique value\n  second line', replacement: 'new',
    });
    await writeFile(file, original);
    const result = await replace();
    expect(result.success).toBe(false);
    expect(result.error).toContain('whitespace');
    expect(result.error).toContain('offset=2, limit=2');
    expect(result.error).toContain('Line 2: leading="\\t", trailing="  ", ending=CRLF');
    expect(result.error).not.toMatch(/unique value|second line|private head/);
    expect(await readFile(file, 'utf8')).toBe(original);
    await writeFile(file, original.repeat(2));
    expect((await replace()).error).not.toMatch(/offset=|leading=/);
    expect(await readFile(file, 'utf8')).toBe(original.repeat(2));
  } finally { await rm(workingDir, {recursive: true, force: true}); }
});

// case: S-474.41
it('does not inject an offset or broad page into normalized anchor reads', async () => {
  const context = {workingDir: process.cwd()};
  const tools = new ToolRegistry(context);
  tools.register(createFsReadTool(context));
  const normalizer = new ToolInputNormalizer(context);
  const read = (input: Record<string, unknown> = {}) => tools.execute('fs_read', normalizer.normalize(
    'fs_read', {path: 'package.json', anchor: '"name": "@kb-labs/agents"', ...input}, makeToolExecCtx(),
  ));
  expect((await read()).output).toContain('Lines: 2-33 of');
  expect((await read({limit: 3})).output).toContain('Lines: 2-4 of');
  expect((await read({offset: 1})).success).toBe(false);
});

// case: S-473.34
it('does not retain an output replaced externally, even after a fresh read', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createFsReplaceTool } = await import('../../src/tools/tools/filesystem/filesystem.js');
  const workingDir = await mkdtemp(join(tmpdir(), 'current-output-'));
  try {
    const context = { workingDir, filesRead: new Set<string>() };
    const tools = new ToolRegistry(context);
    tools.register(createFsReadTool(context));
    tools.register(createFsReplaceTool(context));
    const path = 'example.txt';
    await writeFile(join(workingDir, path), 'old\nkeep\n');
    expect((await tools.execute('fs_read', {path})).success).toBe(true);
    expect((await tools.execute('fs_replace', {path, match: 'old', replacement: 'new'})).success).toBe(true);
    const same = () => tools.execute('fs_replace', {path, match: 'keep', replacement: 'keep'});
    expect((await same()).metadata?.retainedOutput).toBe(true);
    await writeFile(join(workingDir, path), 'external edit\nkeep\n');
    expect((await same()).errorDetails?.code).toBe('FILE_CHANGED_SINCE_READ');
    expect((await tools.execute('fs_read', {path})).success).toBe(true);
    const stale = await same();
    expect(stale.errorDetails?.code).toBe('NO_CHANGE');
    expect(stale.metadata?.retainedOutput).toBeUndefined();
  } finally {
    await rm(workingDir, {recursive: true, force: true});
  }
});

// case: S-474.68
it.each(['.kb', 'dist', 'regular'])('scopes file discovery to the project below %s', async parent => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createGlobSearchTool, createListFilesTool, createCodeStatsTool } =
    await import('../../src/tools/tools/search/search.js');
  const root = await mkdtemp(join(tmpdir(), 'search-scope-'));
  const workingDir = join(root, parent, 'sample project');
  try {
    await mkdir(join(workingDir, 'src/dist'), {recursive: true});
    await writeFile(join(workingDir, 'src/part.ts'), 'export const x = 1;\n');
    await writeFile(join(workingDir, 'src/dist/generated.ts'), 'export const y = 2;\n');
    const tools = new ToolRegistry({workingDir});
    for (const create of [createGlobSearchTool, createListFilesTool, createCodeStatsTool]) {
      tools.register(create({workingDir}));
    }
    for (const directory of ['.', 'src']) {
      const glob = await tools.execute('glob_search', {directory, pattern: '*.ts'});
      const list = await tools.execute('list_files', {directory, recursive: true});
      const stats = await tools.execute('code_stats', {directory});
      for (const result of [glob, list]) {
        expect(result.success).toBe(true);
        expect(result.output).toContain('src/part.ts');
        expect(result.output).not.toContain('generated.ts');
      }
      expect(stats.success).toBe(true);
      expect(stats.output).toContain('Total files: 1');
    }
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
