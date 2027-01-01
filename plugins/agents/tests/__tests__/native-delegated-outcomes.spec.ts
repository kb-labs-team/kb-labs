import { describe, expect, it, vi } from 'vitest';
import { createAsyncTaskToolPack } from '../../src/core/tools/async-task-pack.js';
import { TaskMiddleware } from '../../src/core/middleware/builtin/task-middleware.js';
import { evaluateDelegatedOutcome } from '../../src/core/core/delegated-outcome.js';

const result = {
  success: true, reportOutcome: 'completed' as const, summary: 'Done', filesRead: [], filesModified: [], filesCreated: [],
  iterations: 1, tokensUsed: 1,
};
const request = { task: 'Implement', preset: 'execute' as const, requiredArtifacts: ['src/output.ts'] };

describe('native delegated outcomes', () => {
  // case: S-471.1
  it('requires an explicit preset and forwards artifact requirements through the native tool', async () => {
    const tasks = new TaskMiddleware();
    const submit = createAsyncTaskToolPack(tasks).tools.find(tool => tool.definition.function.name === 'task_submit')!;
    expect(await submit.execute({ description: 'work', task: 'write' })).toMatchObject({ success: false, error: expect.stringContaining('preset') });
    expect(await submit.execute({ description: 'work', task: 'write', preset: 'research', requiredArtifacts: ['out.ts'] })).toMatchObject({ success: false, error: expect.stringContaining('read-only') });
  });
  // case: S-471.3
  it('passes artifact requirements to the child and collects its result', async () => {
    const tasks = new TaskMiddleware();
    const spawn = vi.fn(async () => ({
      success: true, summary: 'Done', filesRead: [], filesModified: [], filesCreated: ['out.ts'],
      iterations: 1, tokensUsed: 1, durationMs: 1, preset: 'execute' as const,
    }));
    tasks.setSpawnFn(spawn);
    const submit = createAsyncTaskToolPack(tasks).tools.find(tool => tool.definition.function.name === 'task_submit')!;
    expect((await submit.execute({ description: 'work', task: 'write', preset: 'execute', requiredArtifacts: ['out.ts'] })).success).toBe(true);
    const listed = tasks.getStatus();
    if (!Array.isArray(listed) || !listed[0]) { throw new Error('Task missing'); }
    expect((await tasks.collect(listed[0].id)).success).toBe(true);
    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ requiredArtifacts: ['out.ts'] }), expect.any(AbortSignal), expect.any(String));
  });
  // case: S-471.1
  it('rejects artifact requests using a read-only preset before starting', async () => {
    const tasks = new TaskMiddleware();
    await expect(tasks.submit('research', { task: 'Write', preset: 'research', requiredArtifacts: ['out.ts'] }))
      .rejects.toThrow(/read.only/i);
  });
  // case: S-471.2
  it('fails a completion without the required file change', () => {
    expect(evaluateDelegatedOutcome(request, result, '/project')).toMatchObject({
      success: false, error: expect.stringContaining('src/output.ts'),
    });
  });
  // case: S-471.3
  it('accepts recorded changes to every required artifact', () => {
    expect(evaluateDelegatedOutcome(request, { ...result, filesCreated: ['src/output.ts'] }, '/project').success).toBe(true);
  });
  // case: S-471.4
  it('accepts research without file changes', () => {
    expect(evaluateDelegatedOutcome({ task: 'Research', preset: 'research' }, result, '/project').success).toBe(true);
  });
  // case: S-472.10
  it('never counts proposed work as a completed delegation', () => {
    expect(evaluateDelegatedOutcome({ task: 'Implement' }, { ...result, reportOutcome: 'guidance' }, '/project').success).toBe(false);
  });
  it('rejects blocked reports and unstructured completions', () => {
    expect(evaluateDelegatedOutcome({ task: 'Research' }, { ...result, reportOutcome: 'blocked' }, '/project').success).toBe(false);
    expect(evaluateDelegatedOutcome({ task: 'Research' }, { ...result, reportOutcome: undefined }, '/project').success).toBe(false);
  });
  it('preserves failed or blocked child results', () => {
    expect(evaluateDelegatedOutcome(request, { ...result, success: false, error: 'blocked' }, '/project'))
      .toMatchObject({ success: false, error: 'blocked' });
  });
});
