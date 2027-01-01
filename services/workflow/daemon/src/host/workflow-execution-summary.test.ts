import { describe, expect, it } from 'vitest';
import { summarizeWorkflowExecution } from './workflow-execution-summary';

describe('workflow execution summary', () => {
  // case: S-045.14
  it('reports ordered steps, dependencies and effective continuation without private values', () => {
    const summary = summarizeWorkflowExecution({
      jobs: {
        check: { runsOn: 'local', steps: [
          { name: 'lint', uses: 'builtin:shell', with: { command: 'secret command' }, env: { TOKEN: 'secret' }, continueOnError: true },
          { name: 'patch', uses: 'builtin:workspace-patch', continueOnError: true },
        ] },
        test: { runsOn: 'local', needs: ['check'], steps: [{ name: 'test', run: 'private' }] },
      },
    });
    expect(summary).toEqual({ implementation: {
      worker: 'services/workflow/daemon/src/worker.ts',
      coordinator: 'services/workflow/engine/src/run-coordinator.ts',
    }, scheduling: { steps: 'sequential', jobs: 'dependencies' }, jobs: [
      { id: 'check', runsOn: 'local', needs: [], steps: [
        { name: 'lint', uses: 'builtin:shell', continueOnError: true },
        { name: 'patch', uses: 'builtin:workspace-patch', continueOnError: false },
      ] },
      { id: 'test', runsOn: 'local', needs: ['check'], steps: [
        { name: 'test', uses: 'builtin:shell', continueOnError: false },
      ] },
    ], truncated: false });
    expect(JSON.stringify(summary)).not.toContain('secret');
  });

  it('omits unavailable specs and bounds large definitions', () => {
    expect(summarizeWorkflowExecution(undefined)).toBeUndefined();
    const jobs = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [
      `job-${index}`, { runsOn: 'local', steps: Array.from({ length: 60 }, () => ({ name: 'step', uses: 'builtin:shell' })) },
    ]));
    const summary = summarizeWorkflowExecution({ jobs });
    expect(summary?.truncated).toBe(true);
    expect(summary?.jobs.length).toBeLessThanOrEqual(32);
    expect(summary?.jobs[0]?.steps.length).toBeLessThanOrEqual(32);
  });
});
