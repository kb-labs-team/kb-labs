import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createToolRegistry } from '../../src/tools/tools/index.js';

// case: S-472.11
it('distinguishes empty from filtered directories through the real registry', async () => {
  const workingDir = mkdtempSync(join(tmpdir(), 'kb-list-'));
  try {
    const registry = createToolRegistry({ workingDir });
    const list = (include_ignored = false) => registry.execute('fs_list', { path: '.', include_ignored });
    expect((await list()).output).toContain('(empty directory)');
    mkdirSync(join(workingDir, '.config'));
    writeFileSync(join(workingDir, '.hidden'), 'hidden');
    mkdirSync(join(workingDir, 'dist'));
    const filtered = await list();
    expect(filtered.output).not.toContain('empty directory');
    expect(filtered.output).toContain('no visible entries');
    expect(filtered.metadata).toMatchObject({ totalEntries: 0, omittedEntries: 3 });
    const builds = await list(true);
    expect(builds.output).toContain('dist/');
    expect(builds.output).not.toMatch(/\.config|\.hidden|empty directory/);
    expect(builds.metadata).toMatchObject({ totalEntries: 1, omittedEntries: 2 });
  } finally { rmSync(workingDir, { recursive: true, force: true }); }
});
