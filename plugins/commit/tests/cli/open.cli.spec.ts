import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';

vi.mock('../../src/core/index.js', () => ({
  loadPlan: vi.fn(),
  getCurrentPlanPath: vi.fn(),
  formatCommitMessage: vi.fn(),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const original = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...original, findRepoRoot: vi.fn().mockResolvedValue('/project') };
});

import { loadPlan } from '../../src/core/index.js';
import commitOpenCommand from '../../src/cli/commands/open.js';

const mockedLoadPlan = vi.mocked(loadPlan);

describe('commit:open', () => {
  beforeEach(() => mockedLoadPlan.mockReset());

  it('points to the published command when no plan exists', async () => {
    mockedLoadPlan.mockResolvedValueOnce(null);

    const { ui, captured } = createCapturedUI();
    await commitOpenCommand.execute(createMockContext({ ui }), {});

    expect(captured.infos.map((entry) => entry.message).join('\n'))
      .toContain('Run `kb commit plan create` to create one.');
  });

  it('keeps a malformed plan error hint attributable through commit plan show error handling', async () => {
    mockedLoadPlan.mockRejectedValueOnce(Object.assign(new Error('Plan could not be loaded.'), {
      code: 'COMMIT_PLAN_FAILED',
      hint: { key: 'errors.commit.open', params: { path: '.kb/commit/plan.json' } },
    }));

    const { ui } = createCapturedUI();
    const result = await commitOpenCommand.execute(createMockContext({ ui }), { json: true });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_PLUGIN_CONTRACT_VIOLATION',
        details: {
          field: 'hint',
          observedType: 'object',
          observedValuePreview: expect.stringContaining('errors.commit.open'),
        },
      },
    });
  });
});
