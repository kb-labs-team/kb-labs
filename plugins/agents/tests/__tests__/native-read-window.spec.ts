import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { makeRunCtx, makeToolExecCtx } from '../../src/sdk/testing.js';
import { ToolInputNormalizer } from '../../src/core/tools/tool-input-normalizer.js';

// case: S-472.3
it('keeps short files whole and explicit reads narrow', () => {
  const workingDir = mkdtempSync(join(tmpdir(), 'native-read-'));
  try {
    writeFileSync(join(workingDir, 'page.ts'), '// row\n'.repeat(85));
    const normalize = new ToolInputNormalizer({ workingDir });
    const ctx = makeToolExecCtx(makeRunCtx(), { toolName: 'fs_read' });
    const input = { path: 'page.ts' };
    expect(normalize.normalize('fs_read', input, ctx).limit).toBeGreaterThanOrEqual(86);
    expect(normalize.normalize('fs_read', { ...input, offset: 5, limit: 2 }, ctx)).toMatchObject({ offset: 5, limit: 2 });
    expect(normalize.normalize('fs_read', { ...input, limit: 9999 }, ctx).limit).toBe(1000);
  } finally { rmSync(workingDir, { recursive: true, force: true }); }
});
