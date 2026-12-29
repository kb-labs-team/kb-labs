import { it, expect } from 'vitest';
import { createShellExecTool } from '../../src/tools/tools/execution/shell.js';

// case: S-226.6
it('keeps the host responsive until a real child exits and preserves chained exit status', async () => {
  const tool = createShellExecTool({ workingDir: process.cwd() });
  let ticked = false;
  const timer = setTimeout(() => { ticked = true; }, 30);
  const result = await tool.executor({ command: 'node -e "setTimeout(() => console.log(42), 220)"' });
  clearTimeout(timer);
  expect(ticked).toBe(true);
  expect(result).toMatchObject({ success: true, output: expect.stringContaining('42') });
  const failure = await tool.executor({ command: 'echo before && node -e "console.error(1234);process.exit(7)"' });
  expect(failure).toMatchObject({ success: false, metadata: { exitCode: 7 } });
  expect(failure.error).toContain('1234');
});

// case: S-471.7
it('retains the successful install across a failed verification and a focused retry', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { PendingOperations } = await import('../../src/core/tools/pending-operations.js');
  const workingDir = await mkdtemp(join(tmpdir(), 'verify-retry-'));
  try {
    await writeFile(join(workingDir, 'package.json'), JSON.stringify({
      name: 'verify-local', private: true, scripts: { verify: 'node verify.cjs' },
    }));
    await writeFile(join(workingDir, 'verify.cjs'), 'process.exit(2)');
    const shell = createShellExecTool({ workingDir });
    const pending = new PendingOperations();
    const run = async (command: string) => {
      const result = await shell.executor({ command });
      pending.record('shell_exec', { command }, result.success, result.output, result.metadata);
      return result;
    };
    expect(await run('npm install --offline --no-audit --no-fund --ignore-scripts && npm run verify'))
      .toMatchObject({ success: false, metadata: { exitCode: 2, completedBuildSteps: 1 } });
    expect(pending.error()).toContain('shell_exec');
    await writeFile(join(workingDir, 'verify.cjs'), 'process.exit(0)');
    expect((await run('npm run verify')).success).toBe(true);
    expect(pending.error()).toBeUndefined();
  } finally { await rm(workingDir, { recursive: true, force: true }); }
});
