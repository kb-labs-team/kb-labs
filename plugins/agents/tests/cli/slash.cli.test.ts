import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  useConfig: vi.fn(),
  executeCliSlashCommand: vi.fn(),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual, useConfig: mocks.useConfig };
});

vi.mock('../../src/cli/slash-command-runner.js', () => ({
  executeCliSlashCommand: mocks.executeCliSlashCommand,
}));

import slashCmd from '../../src/cli/commands/slash.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.useConfig.mockResolvedValue(undefined);
});

describe('agent:slash CLI command', () => {
  it('runs /help by default and returns command output', async () => {
    const payload = { ok: true, commands: ['/help', '/compact'] };
    mocks.executeCliSlashCommand.mockResolvedValue(payload);
    const { ui, captured } = createCapturedUI();

    const res = await slashCmd.execute(
      createMockContext({ ui, cwd: '/repo' }),
      { flags: { json: false } } as never,
    );

    expect(res).toEqual(payload);
    expect(mocks.executeCliSlashCommand).toHaveBeenCalledWith('/repo', '/help', expect.anything(), {
      sessionId: undefined,
      proposalId: undefined,
      decision: undefined,
    });
    expect(captured.infos.length).toBe(1);
  });

  it('returns KB_RUNTIME_INPUT_INVALID when slash runner throws', async () => {
    mocks.executeCliSlashCommand.mockRejectedValue(new Error('Unknown slash command'));
    const res = await slashCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: '/repo' }),
      { flags: { command: '/bogus', json: true } } as never,
    );

    expect(res).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'Unknown slash command' },
    });
  });
});
