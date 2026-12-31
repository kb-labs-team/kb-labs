import { describe, expect, it } from 'vitest';
import { readPlanSteps } from '../../src/core/planning/plan-steps.js';

describe('readPlanSteps', () => {
  it('parses bulleted and numbered actions under execution headings', () => {
    const markdown = [
      '# Plan Title',
      '## Steps',
      'Main implementation pass.',
      '- Create the schema',
      '* Wire the handler',
      '+ Add validation',
      '1. Run unit tests',
      '2) Verify build output',
    ].join('\n');

    expect(readPlanSteps(markdown)).toEqual([
      {
        title: 'Steps',
        description: 'Main implementation pass.',
        actions: [
          'Create the schema',
          'Wire the handler',
          'Add validation',
          'Run unit tests',
          'Verify build output',
        ],
      },
    ]);
  });

  it('supports Step, Execution Plan, Phase, and nested level-3 subsections', () => {
    const markdown = [
      '## Execution Plan',
      '### Phase A',
      'Prepare files.',
      '- Read source',
      '### Phase B',
      'Apply changes.',
      '- Edit module',
      '## Phase 2: Verify',
      '- Run vitest',
    ].join('\n');

    expect(readPlanSteps(markdown)).toEqual([
      { title: 'Phase A', description: 'Prepare files.', actions: ['Read source'] },
      { title: 'Phase B', description: 'Apply changes.', actions: ['Edit module'] },
      { title: 'Phase 2: Verify', description: '', actions: ['Run vitest'] },
    ]);
  });

  it('ignores list items outside execution sections and inside fenced code blocks', () => {
    const markdown = [
      '## Overview',
      '- Not an action',
      '## Steps',
      '```markdown',
      '## Fake Heading',
      '- Not an action either',
      '```',
      '~~~text',
      '- Also fenced',
      '~~~',
      '- Real action',
      '## Risks',
      '- Still not an action',
    ].join('\n');

    expect(readPlanSteps(markdown)).toEqual([
      { title: 'Steps', description: '', actions: ['Real action'] },
    ]);
  });

  it('drops groups that have no actions and handles CRLF line endings', () => {
    const markdown = '## Steps\r\nJust prose here.\r\n\r\n## Phase 1\r\n- Do thing\r\n';

    expect(readPlanSteps(markdown)).toEqual([
      { title: 'Phase 1', description: '', actions: ['Do thing'] },
    ]);
  });
});
