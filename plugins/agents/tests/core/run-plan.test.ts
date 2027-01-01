import { describe, expect, it } from 'vitest';
import { runPlanTool } from '../../src/core/tools/run-plan.js';

describe('runPlanTool', () => {
  it('exposes update_plan metadata as a read-only planning tool', () => {
    expect(runPlanTool.readOnly).toBe(true);
    expect(runPlanTool.capability).toBe('planning');
    expect(runPlanTool.concurrencySafe).toBe(false);
    expect(runPlanTool.definition.function.name).toBe('update_plan');
  });

  it('rejects missing, empty, or oversized plans', async () => {
    expect(await runPlanTool.execute({})).toEqual({
      success: false,
      error: 'Supply 1 to 6 checklist items in plan.',
    });
    expect(await runPlanTool.execute({ plan: [] })).toEqual({
      success: false,
      error: 'Supply 1 to 6 checklist items in plan.',
    });
    const seven = Array.from({ length: 7 }, (_, i) => ({ step: `Step ${i}`, status: 'pending' }));
    expect(await runPlanTool.execute({ plan: seven })).toEqual({
      success: false,
      error: 'Supply 1 to 6 checklist items in plan.',
    });
  });

  it('rejects invalid step entries and multiple in_progress items', async () => {
    const invalidEntries = [
      [{ step: '   ', status: 'pending' }],
      [{ step: 'line1\nline2', status: 'pending' }],
      [{ step: 'a'.repeat(181), status: 'pending' }],
      [{ step: 'Bad status', status: 'done' }],
      [null],
    ];
    for (const plan of invalidEntries) {
      expect(await runPlanTool.execute({ plan })).toEqual({
        success: false,
        error: 'Each item needs a short single-line step and status pending, in_progress or completed.',
      });
    }

    expect(await runPlanTool.execute({
      plan: [
        { step: 'First', status: 'in_progress' },
        { step: 'Second', status: 'in_progress' },
      ],
    })).toEqual({
      success: false,
      error: 'Keep at most one step in_progress.',
    });
  });

  it('formats a valid checklist and redacts secrets in step text', async () => {
    const fakeKey = 'sk-' + 'test'.repeat(8);
    const result = await runPlanTool.execute({
      plan: [
        { step: '  Inspect config  ', status: 'completed' },
        { step: `Rotate ${fakeKey}`, status: 'in_progress' },
        { step: 'Run tests', status: 'pending' },
      ],
    });

    expect(result.success).toBe(true);
    expect(result.output).toBe('Checklist updated. Continue the next authorized action.');
    expect(result.metadata?.runChecklist).toBe([
      '- [completed] Inspect config',
      '- [in_progress] Rotate [REDACTED:openai-key]',
      '- [pending] Run tests',
    ].join('\n'));
  });
});
