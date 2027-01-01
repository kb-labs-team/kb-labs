import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { AgentEvent } from '../../src/contracts/index.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import { ObservabilityMiddleware } from '../../src/core/middleware/builtin/observability-middleware.js';
import { makeRunCtx, makeToolExecCtx } from '../../src/sdk/testing.js';
import { createFsReadTool, createFsReplaceTool } from '../../src/tools/tools/filesystem/filesystem.js';

// case: S-372.7
it('lists successful replacements in the final trace of an incomplete run', async () => {
  const workingDir = mkdtempSync(join(tmpdir(), 'kb-file-outcomes-'));
  try {
    const changed = ['manager.go', 'checker.go', 'probe.go', 'health_test.go'];
    const untouched = 'unchanged.go';
    const toolContext = { workingDir, filesRead: new Set<string>(), filesReadHash: new Map<string, string>() };
    const readTool = createFsReadTool(toolContext);
    for (const path of [...changed, untouched]) {
      writeFileSync(join(workingDir, path), 'original\n');
      expect((await readTool.executor({ path })).success).toBe(true);
    }

    const events: AgentEvent[] = [];
    const run = makeRunCtx({ iteration: 1, eventBus: createEventBus() });
    const observer = new ObservabilityMiddleware('agent', undefined, 'session', event => events.push(event));
    const edit = createFsReplaceTool(toolContext);
    observer.onStart(run);

    const attempts = [
      ...changed.map(path => ({ path, match: 'original', replacement: 'updated', success: true })),
      { path: changed[0]!, match: 'updated', replacement: 'verified', success: true },
      { path: untouched, match: 'missing', replacement: 'updated', success: false },
    ];
    for (const [index, { success, ...input }] of attempts.entries()) {
      const toolCallId = `replace-${index}`;
      const result = await edit.executor(input);
      expect(result.success).toBe(success);
      observer.afterToolExec(makeToolExecCtx(run, { toolName: 'fs_replace', toolCallId, input }), {
        success: result.success, output: result.output ?? result.error ?? '', metadata: result.metadata, toolCallId,
      });
    }

    observer.onStop(run, 'report_incomplete');
    expect(events.find(event => event.type === 'agent:end')?.data).toMatchObject({
      success: false,
      stopReason: 'report_incomplete',
      filesCreated: [],
      filesModified: changed,
    });
  } finally {
    rmSync(workingDir, { recursive: true, force: true });
  }
});
