import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ToolVerificationRole } from '../../src/contracts/tool-pack.js';
import { VerificationState } from '../../src/core/execution/verification-state.js';
import { createGoVerificationSession, goVerificationRole } from '../../src/core/tools/go-verification.js';

const verification: ToolVerificationRole = {
  hasEvidence: result => result.metadata?.assertionsPassed === 1,
};
const check = { toolName: 'check_formula', verification, mutates: false, singleCall: true };
const pass = { success: true, metadata: { assertionsPassed: 1 } };
const edit = { toolName: 'save_formula', mutates: true, singleCall: true };

describe('verification state', () => {
  // case: S-473.4
  it('requires a new standalone pass after any potential mutation', () => {
    const state = new VerificationState(check.toolName, true);
    state.observe({ ...check, result: pass });
    expect(state.status).toBe('passed');

    state.observe({ ...edit, result: { success: false } });
    expect(state.status).toBe('pending');
    expect(state.needsVerification).toBe(true);

    state.observe({ ...check, singleCall: false, result: pass });
    expect(state.needsVerification).toBe(true);

    state.observe({ ...check, result: pass });
    expect(state.needsVerification).toBe(false);
  });

  // case: S-473.4
  it('requires affirmative evidence from the selected verifier', () => {
    const state = new VerificationState(check.toolName, true);
    state.observe({ ...check, verification: undefined, result: pass });
    state.observe({ ...check, toolName: 'check_other_formula', result: pass });
    expect(state.status).toBe('pending');

    state.observe({ ...check, result: { success: true, output: 'No assertions were selected' } });
    expect(state.status).toBe('failed');

    state.observe({ ...check, result: { ...pass, success: false } });
    state.observe({ ...check, toolName: 'check_other_formula', result: pass });
    expect(state.needsVerification).toBe(true);
    expect(state.status).toBe('failed');
  });

  // case: S-473.5
  it('lets a mutation-only check remain optional for read-only work', () => {
    const state = new VerificationState(check.toolName);
    expect(state.needsVerification).toBe(false);

    state.observe({ toolName: 'read_formula', mutates: false, singleCall: true, result: pass });
    expect(state.status).toBeUndefined();
    expect(state.needsVerification).toBe(false);

    state.observe(edit);
    expect(state.status).toBe('pending');
    expect(state.needsVerification).toBe(true);
  });

  // case: S-473.5
  it('does not impose a check for an unselected verifier', () => {
    const state = new VerificationState();
    state.observe(edit);
    state.observe({ ...check, result: pass });
    expect(state.status).toBeUndefined();
    expect(state.needsVerification).toBe(false);
  });
});

describe('Go verification role', () => {
  // case: S-491.15
  it('counts observed passing tests as evidence', () => {
    expect(goVerificationRole.hasEvidence({ success: true, output: 'PASS' })).toBe(false);
    expect(goVerificationRole.hasEvidence({ success: true, metadata: { passedTests: 0 } })).toBe(false);
    expect(goVerificationRole.hasEvidence({ success: true, metadata: { passedTests: 1 } })).toBe(true);
  });

  // case: S-491.15
  it('uses the full-package check result as evidence only when a test runs and passes', async ({ skip }) => {
    if (process.platform !== 'darwin') { skip(); }
    const root = await mkdtemp(join(tmpdir(), 'kb-go-verification-state-'));
    const session = createGoVerificationSession();
    try {
      await writeFile(join(root, 'go.mod'), 'module example.org/fixture\n\ngo 1.24\n');
      await writeFile(join(root, 'fixture.go'), 'package fixture\n');
      const state = new VerificationState('workspace_check', true);
      const observation = { ...check, toolName: 'workspace_check', verification: goVerificationRole };
      state.observe({ ...observation, result: await session.verify(root, '.:.') });
      expect(state.status).toBe('failed');

      await writeFile(join(root, 'fixture_test.go'), 'package fixture\nimport "testing"\nfunc TestFixture(t *testing.T) {}\n');
      state.observe({ ...observation, result: await session.verify(root, '.:.') });
      expect(state.status).toBe('passed');
    } finally {
      await session.close();
      await rm(root, { force: true, recursive: true });
    }
  }, 180_000);
});

// case: S-473.18
it.each(['pending', 'failed', 'passed'] as const)('enforces a %s selected check on a custom loop result', async status => {
  const {settleRun} = await import('../../src/core/execution/settle-run.js');
  const result = await settleRun(null, {
    summary: 'claimed completion', success: true, iterations: 1, tokensUsed: 0,
    filesRead: [], filesCreated: [], filesModified: ['file.txt'], changeVerification: { status, tool: 'check' },
  }, {workingDir: process.cwd(), maxIterations: 1, temperature: 0}, 'task', 'run', new AbortController().signal);
  expect(result.success).toBe(status === 'passed');
  if (status !== 'passed') { expect(result.summary).not.toContain('claimed completion'); }
});
