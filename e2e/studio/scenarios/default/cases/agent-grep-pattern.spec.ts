import { test, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { createGrepSearchTool } from '../../../../../plugins/agents/src/tools/tools/search/search';

test('grep searches alternatives and literal leading dashes @S-364.30', async ({}, testInfo) => {
  const workingDir = testInfo.outputPath('grep-fixture');
  await mkdir(workingDir, { recursive: true });
  await writeFile(workingDir + '/sample.txt', '--alpha\nbeta\n--alpha|beta\n');
  const tool = createGrepSearchTool({ workingDir } as Parameters<typeof createGrepSearchTool>[0]);
  for (const mode of ['regex', 'auto', 'literal']) {
    const result = await tool.executor({ pattern: '--alpha|beta', mode });
    expect(result.success).toBe(true);
    expect(result.output).toContain('sample.txt:3\n');
    expect(result.output.includes('sample.txt:1\n')).toBe(mode !== 'literal');
    expect(result.output.includes('sample.txt:2\n')).toBe(mode !== 'literal');
  }
});
