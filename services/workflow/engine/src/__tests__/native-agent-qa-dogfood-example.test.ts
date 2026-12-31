import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

describe('native agent QA dogfood workflow example', () => {
  // case: S-329.1
  it('captures workspace patch before invoking verb-last qa verify run', async () => {
    const workflowPath = new URL('../../../examples/native-agent-qa-dogfood.yml', import.meta.url);
    const workflow = parse(await readFile(workflowPath, 'utf8')) as {
      inputs?: Record<string, { type?: string; required?: boolean; default?: unknown }>;
      jobs?: Record<string, { steps?: Array<{ id?: string; uses?: string; with?: Record<string, unknown> }> }>;
    };
    const steps = workflow.jobs?.dogfood?.steps ?? [];
    const patchIdx = steps.findIndex((step) => step.uses === 'builtin:workspace-patch');
    const qaIdx = steps.findIndex((step) => step.id === 'qa');
    const qaStep = steps[qaIdx];

    expect(patchIdx).toBeGreaterThan(-1);
    expect(patchIdx).toBeLessThan(qaIdx);
    expect(workflow.inputs?.qa_base).toMatchObject({ type: 'string', default: 'HEAD' });
    expect(qaStep?.uses).toBe('command:qa verify run');
    expect(qaStep?.with?.base).toBe('${{ inputs.qa_base }}');
  });
});
