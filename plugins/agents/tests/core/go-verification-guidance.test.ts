import { describe, expect, it } from 'vitest';
import { createGoVerificationGuidance } from '../../src/core/tools/go-verification-guidance.js';
import { makeLLMCtx, makeRunCtx, makeToolExecCtx, makeToolOutput } from '../../src/sdk/testing.js';
import type { LLMTool } from '@kb-labs/sdk';

function toolDef(name: string): LLMTool {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: 'object', properties: {} },
  };
}

function makeChangedTracker() {
  const seen = new Set<string>();
  return (text: string): boolean => {
    if (seen.has(text)) {
      return false;
    }
    seen.add(text);
    return true;
  };
}

describe('createGoVerificationGuidance', () => {
  it('returns no lines when verify_go is not in run tools', () => {
    const guidance = createGoVerificationGuidance();
    const run = makeRunCtx({ tools: [toolDef('fs_read')] });

    expect(guidance.lines(run, makeChangedTracker(), 5)).toEqual([]);
  });

  it('prompts to run verify_go after a repair edit follows a failed check', () => {
    const guidance = createGoVerificationGuidance();
    const run = makeRunCtx({ tools: [toolDef('verify_go'), toolDef('fs_write')] });
    run.meta.set('verification', 'changedOnly', true);
    run.meta.set('verification', 'status', 'failed');

    guidance.progressAfter?.(
      makeToolExecCtx(run, { toolName: 'verify_go' }),
      makeToolOutput({ success: false, metadata: { failedNames: ['TestBroken'] } }),
    );
    run.meta.set('verification', 'status', 'pending');
    guidance.progressAfter?.(
      makeToolExecCtx(run, { toolName: 'fs_write', input: { path: 'pkg/fix.go' } }),
      makeToolOutput({ success: true, output: 'updated', metadata: { filePath: 'pkg/fix.go' } }),
    );

    const prompt = guidance.beforeProgress?.(makeLLMCtx(run), {
      inspections: 0,
      files: [],
      phase: 'early',
    });

    expect(typeof prompt).toBe('string');
    expect(prompt).toContain('verify_go alone with {} now');
  });

  it('asks to stop repeating verify_go after two consecutive passing checks without edits', () => {
    const guidance = createGoVerificationGuidance();
    const run = makeRunCtx({ tools: [toolDef('verify_go')] });
    run.meta.set('verification', 'status', 'passed');
    run.meta.set('verification', 'otherEdit', true);

    guidance.progressAfter?.(
      makeToolExecCtx(run, { toolName: 'verify_go' }),
      makeToolOutput({ success: true }),
    );
    guidance.progressAfter?.(
      makeToolExecCtx(run, { toolName: 'verify_go' }),
      makeToolOutput({ success: true }),
    );

    const prompt = guidance.beforeProgress?.(makeLLMCtx(run), {
      inspections: 2,
      files: [],
      phase: 'early',
    });

    expect(prompt).toEqual({
      text: expect.stringContaining('already passed twice without an intervening edit'),
      resetInspections: true,
    });
  });

  it('resets consecutive check tracking on progressReset', () => {
    const guidance = createGoVerificationGuidance();
    const run = makeRunCtx({ tools: [toolDef('verify_go')] });
    run.meta.set('verification', 'status', 'passed');
    run.meta.set('verification', 'otherEdit', true);

    guidance.progressAfter?.(makeToolExecCtx(run, { toolName: 'verify_go' }), makeToolOutput({ success: true }));
    guidance.progressAfter?.(makeToolExecCtx(run, { toolName: 'verify_go' }), makeToolOutput({ success: true }));
    guidance.progressReset?.();

    const prompt = guidance.beforeProgress?.(makeLLMCtx(run), {
      inspections: 2,
      files: [],
      phase: 'early',
    });

    expect(prompt).toBeUndefined();
  });

  it('suggests writing a sibling *_test.go regression test in late phase once', () => {
    const guidance = createGoVerificationGuidance();
    const run = makeRunCtx({ tools: [toolDef('verify_go'), toolDef('fs_write')] });
    run.meta.set('verification', 'changedOnly', true);

    const state = {
      inspections: 4,
      files: ['pkg/foo/bar.go', 'pkg/foo/bar_test.go'],
      phase: 'late' as const,
    };

    const first = guidance.beforeProgress?.(makeLLMCtx(run), state);
    const second = guidance.beforeProgress?.(makeLLMCtx(run), state);

    expect(typeof first).toBe('string');
    expect(first).toContain('sibling *_test.go file');
    expect(second).toBeUndefined();
  });

  it('records sanitized build failure diagnostics and clears stale metadata on edit', () => {
    const guidance = createGoVerificationGuidance();
    const run = makeRunCtx({ tools: [toolDef('verify_go'), toolDef('fs_edit')] });
    run.meta.set('verification', 'status', 'failed');
    run.meta.set('verification', 'changedOnly', true);

    guidance.afterTool(
      makeToolExecCtx(run, { toolName: 'verify_go' }),
      makeToolOutput({
        success: false,
        metadata: {
          packagesWithoutChanges: ['./pkg/ok', '../escape'],
          buildFailure: {
            package: './pkg/broken',
            locations: ['pkg/broken/a.go:12:3', 'not-a-location'],
          },
          selectedTests: 3,
          passedTests: 1,
          addedTests: 2,
          modifiedTests: 1,
        },
      }),
    );

    expect(run.meta.get<string>('verification', 'packagesWithoutChanges')).toBe('./pkg/ok');
    expect(run.meta.get<string>('verification', 'checkDiagnostic')).toBe(
      'Build failed in ./pkg/broken at pkg/broken/a.go:12:3. Repair compilation before evaluating behavior.',
    );
    expect(run.meta.get<string>('verification', 'counts')).toBe(
      '1/3 focused tests passed (selection: 2 new, 1 modified existing)',
    );

    const lines = guidance.lines(run, makeChangedTracker(), 3);
    expect(lines.some(line => line.includes('Reserve time for compilation and repairs.'))).toBe(true);
    expect(lines.some(line => line.includes('No focused test selected in: ./pkg/ok.'))).toBe(true);
    expect(lines.some(line => line.includes('Build failed in ./pkg/broken'))).toBe(true);

    guidance.afterTool(
      makeToolExecCtx(run, { toolName: 'fs_edit', input: { path: 'pkg/broken/a.go' } }),
      makeToolOutput({ success: true }),
    );
    expect(run.meta.get<string>('verification', 'counts')).toBe('');
    expect(run.meta.get<string>('verification', 'packagesWithoutChanges')).toBe('');
    expect(run.meta.get<boolean>('verification', 'otherEdit')).toBe(true);
  });

  it('records failed test names, regressions, and flags checklist review on passing focused check', () => {
    const guidance = createGoVerificationGuidance();
    const run = makeRunCtx({ tools: [toolDef('verify_go')] });
    run.meta.set('verification', 'changedOnly', true);
    run.meta.set('verification', 'otherEdit', true);
    run.meta.set('loop', 'runChecklist', '- [in_progress] Fix parser');

    guidance.afterTool(
      makeToolExecCtx(run, { toolName: 'verify_go' }),
      makeToolOutput({
        success: false,
        metadata: {
          failedNames: ['TestParser', 'bad name'],
          regressedTests: ['./pkg/TestOld'],
        },
      }),
    );

    expect(run.meta.get<string>('verification', 'checkDiagnostic')).toBe(
      'Failed focused tests: TestParser. Inspect the failing assertions before retrying. Previously passed, now failing: ./pkg/TestOld. Review the latest edits and preserve the passing behavior.',
    );

    guidance.afterTool(
      makeToolExecCtx(run, { toolName: 'verify_go' }),
      makeToolOutput({
        success: true,
        metadata: {
          selectedTests: 2,
          passedTests: 2,
          originalPasses: ['./pkg/TestControl'],
          originalFailures: ['./pkg/TestBug'],
          comparisonIncomplete: true,
        },
      }),
    );

    run.meta.set('verification', 'status', 'passed');
    expect(run.meta.get<boolean>('loop', 'checklistNeedsReview')).toBe(true);
    const lines = guidance.lines(run, makeChangedTracker(), undefined);
    expect(lines.some(line => line.includes('Failed on original package sources: ./pkg/TestBug.'))).toBe(true);
    expect(lines.some(line => line.includes('Original package comparison incomplete.'))).toBe(true);
    expect(lines.some(line => line.includes('Already passed against original package sources: ./pkg/TestControl.'))).toBe(true);
  });
});
