import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createToolRegistry } from '../../src/tools/index.js';
import type { ToolContext } from '../../src/tools/types.js';

const complete = vi.hoisted(() => vi.fn());
vi.mock('@kb-labs/sdk', async original => ({
  ...await original<typeof import('@kb-labs/sdk')>(), useLLM: () => ({ complete }),
}));

const valid = 'SPECIFICITY: 1\nACTIONABILITY: 1\nCOMPLETENESS: 1\nVERIFICATION: 1';
const content = [
  '# Change the preview', '## Task', 'Preserve case.', '## Steps',
  '1. Update `src/paint.py` to trim without lowercasing.',
  '2. Test mixed case in `tests/check.py`.',
  '## Verification', '- Run `python3 tests/check.py`.',
].join('\n');
const roots: string[] = [];
async function setup() {
  const workingDir = await mkdtemp(join(tmpdir(), 'plan-review-'));
  roots.push(workingDir);
  const context: ToolContext = {
    workingDir, sessionId: 'draft', currentTask: 'Preserve case.',
    allowedTools: new Set(['report', 'plan_write', 'plan_validate']), planReview: {},
  };
  const registry = createToolRegistry(context);
  const save = (text: string) => registry.execute('plan_write', { content: text });
  const review = () => registry.execute('plan_validate', {});
  const report = () => registry.execute('report', { answer: 'Ready for review.' });
  expect((await save(content)).success).toBe(true);
  return { context, save, review, report };
}

describe('Plan review', () => {
  afterEach(async () => {
    complete.mockReset();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  // case: S-473.37
  it('requires review of this exact draft before reporting', async () => {
    const { save, review, report } = await setup();
    expect((await report()).success).toBe(false);
    complete.mockResolvedValue({ content: valid });
    expect(await review()).toMatchObject({ success: true, metadata: { passed: true } });
    expect(complete.mock.calls[0]![0]).toContain(content);
    expect(complete.mock.calls[0]![0]).toContain('Preserve case.');
    expect((await report()).success).toBe(true);
    expect((await save(content + '\nChanged.')).success).toBe(true);
    expect((await report()).success).toBe(false);
  });

  // case: S-473.37
  it.each(['invalid', valid.replace('1', '2'), valid.replaceAll('1', '0'), valid + '\nSPECIFICITY: 0'])(
    'rejects invalid or negative reviews (%#)', async response => {
      const { review, report } = await setup();
      complete.mockResolvedValue({ content: response });
      expect((await review()).success).toBe(false);
      expect((await report()).success).toBe(false);
    });

  // case: S-473.37
  it('discards review of a replaced draft while waiting for the evaluator', async () => {
    const { save, review, report } = await setup();
    complete.mockImplementationOnce(async () => {
      await save(content + '\nChanged.');
      return { content: valid };
    });
    expect((await review()).success).toBe(false);
    expect(complete).toHaveBeenCalledOnce();
    expect((await report()).success).toBe(false);
  });
});
