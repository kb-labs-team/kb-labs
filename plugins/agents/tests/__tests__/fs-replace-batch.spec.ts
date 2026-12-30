import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ToolRegistry } from '../../src/tools/registry.js';
import { createFsReplaceTool } from '../../src/tools/tools/filesystem/filesystem.js';

// case: S-474.70
it('validates all replacements against the original file before writing once', async () => {
  const workingDir = await mkdtemp(join(tmpdir(), 'replace-batch-'));
  const file = join(workingDir, 'source.txt');
  const original = 'alpha\nbeta\ngamma\nrepeat repeat';
  try {
    const tools = new ToolRegistry({ workingDir });
    tools.register(createFsReplaceTool({ workingDir }));
    const replace = (additionalReplacements: unknown, replace_all = false) => tools.execute('fs_replace', {
      path: 'source.txt', match: 'alpha', replacement: 'beta', additionalReplacements, replace_all,
    });
    for (const extra of [
      [{ match: 'absent', replacement: 'x' }],
      [{ match: 'repeat', replacement: 'x' }],
      [{ match: 'lpha', replacement: 'x' }],
    ]) {
      await writeFile(file, original);
      expect((await replace(extra)).success).toBe(false);
      expect(await readFile(file, 'utf8')).toBe(original);
    }
    await writeFile(file, original);
    const extra = [{ match: 'beta', replacement: '$&' }];
    expect((await replace(extra, true)).success).toBe(false);
    expect(await readFile(file, 'utf8')).toBe(original);
    const result = await replace(extra);
    expect(result.success).toBe(true);
    expect(await readFile(file, 'utf8')).toBe('beta\n$&\ngamma\nrepeat repeat');
    expect(result.metadata?.changeSnapshot).toMatchObject({
      operation: 'patch', beforeContent: original, afterContent: 'beta\n$&\ngamma\nrepeat repeat',
    });
  } finally { await rm(workingDir, { recursive: true, force: true }); }
});

// case: S-474.70
it('rejects stale reads, overlapping occurrences and oversized batches', async () => {
  const workingDir = await mkdtemp(join(tmpdir(), 'replace-stale-'));
  const file = join(workingDir, 'source.txt');
  try {
    const { createFsReadTool } = await import('../../src/tools/tools/filesystem/filesystem.js');
    const context = { workingDir, filesRead: new Set<string>() };
    const tools = new ToolRegistry(context);
    tools.register(createFsReadTool(context));
    tools.register(createFsReplaceTool(context));
    const input = { path: 'source.txt', match: 'head', replacement: 'HEAD',
      additionalReplacements: [{ match: 'aaa', replacement: 'x' }] };
    await writeFile(file, 'head\naaaa');
    await tools.execute('fs_read', { path: 'source.txt' });
    expect((await tools.execute('fs_replace', input)).success).toBe(false);
    expect(await readFile(file, 'utf8')).toBe('head\naaaa');
    await writeFile(file, 'head\naaa');
    expect((await tools.execute('fs_replace', input)).errorDetails?.code).toBe('FILE_CHANGED_SINCE_READ');
    expect(await readFile(file, 'utf8')).toBe('head\naaa');
    await tools.execute('fs_read', { path: 'source.txt' });
    expect((await tools.execute('fs_replace', { ...input, additionalReplacements: Array(6).fill(input.additionalReplacements[0]) })).success).toBe(false);
    expect(await readFile(file, 'utf8')).toBe('head\naaa');
  } finally { await rm(workingDir, { recursive: true, force: true }); }
});

// case: S-474.70
it('requests one approval for all edits to the same file in ask mode', async () => {
  const { authorizeTool } = await import('../../src/core/tools/tool-authority.js');
  const workingDir = await mkdtemp(join(tmpdir(), 'replace-ask-'));
  const file = join(workingDir, 'source.txt');
  try {
    await writeFile(file, 'one two');
    const tools = new ToolRegistry({ workingDir });
    tools.register(createFsReplaceTool({ workingDir }));
    let approvals = 0;
    tools.setAuthorizer((name, input) => authorizeTool(
      { name, input, workingDir, capability: 'filesystem', readOnly: false }, 'ask',
      { confirm: async () => { approvals++; return true; } },
    ));
    const result = await tools.execute('fs_replace', {
      path: 'source.txt', match: 'one', replacement: 'ONE',
      additionalReplacements: [{ match: 'two', replacement: 'TWO' }],
    });
    expect(result.success).toBe(true);
    expect(approvals).toBe(1);
    expect(await readFile(file, 'utf8')).toBe('ONE TWO');
  } finally { await rm(workingDir, { recursive: true, force: true }); }
});
