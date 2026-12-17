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
