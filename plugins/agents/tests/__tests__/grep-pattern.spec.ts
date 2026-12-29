import { expect, it } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGrepSearchTool } from '../../src/tools/tools/search/search.js';
import type { ToolContext } from '../../src/tools/types.js';

// case: S-364.30
it('treats leading dashes as pattern text in every mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'grep-pattern-'));
  try {
    await writeFile(join(dir, 'sample.txt'), '--alpha\nbeta\n--alpha|beta\n');
    const tool = createGrepSearchTool({ workingDir: dir } as ToolContext);
    for (const mode of ['regex', 'auto', 'literal']) {
      const result = await tool.executor({ pattern: '--alpha|beta', mode });
      expect(result.success).toBe(true);
      expect(result.output).toContain('--alpha|beta');
      expect(result.output?.includes('sample.txt:1\n')).toBe(mode !== 'literal');
      expect(result.output?.includes('sample.txt:2\n')).toBe(mode !== 'literal');
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// case: S-474.63
it('distinguishes a failed regex from zero literal fallback hits and keeps exact hits available', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'grep-fallback-'));
  try {
    const file = join(dir, 'sample_test.go');
    const pattern = 'DefaultSelection|SkippedBuilds|ManualOnly|RunOptions|Run(';
    const tool = createGrepSearchTool({ workingDir: dir });
    const input = { pattern, filePattern: '*_test.go' };
    await writeFile(file, 'func TestDefaultSelection() {}\n');

    const empty = await tool.executor(input);
    expect(empty.success).toBe(true);
    expect(empty.output).toContain('Invalid regular expression');
    expect(empty.output).toContain('No literal matches');
    expect(empty.output).toContain('mode="regex"');
    expect(empty.metadata).toMatchObject({ modeUsed: 'literal', totalMatches: 0 });

    const regex = await tool.executor({ ...input, mode: 'regex' });
    expect(regex.success).toBe(false);
    expect(regex.error).toContain('Invalid regular expression');
    expect(regex.error).toContain('mode="literal"');

    const corrected = await tool.executor({ ...input, pattern: String.raw`DefaultSelection|SkippedBuilds|ManualOnly|RunOptions|Run\(`, mode: 'regex' });
    expect(corrected.success).toBe(true);
    expect(corrected.output).toContain('sample_test.go:1');
    expect(corrected.output).not.toContain('literal fallback');

    await writeFile(file, `// ${pattern}\n`);
    const found = await tool.executor(input);
    expect(found.success).toBe(true);
    expect(found.output).toContain('Invalid regular expression');
    expect(found.output).toContain('literal fallback');
    expect(found.output).toContain('mode="regex"');
    expect(found.output).toContain(`sample_test.go:1\n    // ${pattern}`);
    expect(found.metadata).toMatchObject({ modeUsed: 'literal', totalMatches: 1 });

    const literal = await tool.executor({ ...input, mode: 'literal' });
    expect(literal.success).toBe(true);
    expect(literal.output).not.toContain('Invalid regular expression');
    expect(literal.metadata).toMatchObject({ modeUsed: 'literal', totalMatches: 1 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// case: S-474.26
it('groups long grep pages and advances by displayed rows across the old window', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'grep-pages-'));
  try {
    const rows = Array.from({length: 507}, (_, index) => 'hit-' + index + '-' + 'x'.repeat(90));
    await writeFile(join(dir, 'sample.txt'), rows.join('\n'));
    const tool = createGrepSearchTool({workingDir: dir});
    let offset = 0;
    while (offset < rows.length) {
      const result = await tool.executor({pattern: 'hit-', limit: 100, offset});
      expect(result.metadata?.totalMatches).toBe(rows.length);
      const output = String(result.output);
      expect(output.length).toBeLessThanOrEqual(8000);
      const visible = [...output.matchAll(/hit-(\d+)-/g)].map(match => Number(match[1]));
      expect(visible.length).toBeGreaterThan(0);
      expect(visible).toEqual(visible.map((_, i) => offset + i));
      if (visible.length > 10) {expect(output.match(/sample\.txt/g)).toHaveLength(1);}
      offset += visible.length;
      expect(result.metadata?.nextOffset).toBe(offset < rows.length ? offset : null);
      if (offset < rows.length) {expect(output).toContain('offset=' + offset);}
    }
  } finally {await rm(dir, {recursive: true, force: true});}
});
