import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  validateEffort: vi.fn(),
}));

vi.mock('../../src/rest/model-capabilities.js', () => ({
  validateEffort: mocks.validateEffort,
}));

import runCmd from '../../src/cli/commands/run.js';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('agent:run CLI command', () => {
  it('rejects invalid tier or reasoning-effort before starting execution', async () => {
    const badTier = await runCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { tier: 'ultra', task: 'hello' } } as never,
    );
    expect(badTier).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'Invalid model tier or reasoning effort.' },
    });
    expect(mocks.validateEffort).not.toHaveBeenCalled();

    const badEffort = await runCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { tier: 'medium', 'reasoning-effort': 'extreme', task: 'hello' } } as never,
    );
    expect(badEffort).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
  });

  it('surfaces validateEffort rejection as KB_RUNTIME_INPUT_INVALID', async () => {
    mocks.validateEffort.mockRejectedValue(new Error('high effort is not supported on small tier'));
    const res = await runCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { tier: 'small', 'reasoning-effort': 'high', task: 'hello' } } as never,
    );
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_INPUT_INVALID',
        message: 'high effort is not supported on small tier',
      },
    });
  });
});
