import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { listCommitments } from '../../../src/core/index.js';
import command from '../../../src/commands/commitment-add.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:commitment.add', () => {
  it('records a commitment and parses the ISO reminder date', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ flags: { text: 'Send X', person: 'per_1', 'remind-at': '2026-09-01' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({
      text: 'Send X',
      personId: 'per_1',
      status: 'open',
      remindAt: Date.parse('2026-09-01'),
      staleAfterDays: 14,
    });
    expect(captured.infos[0]?.message).toContain('Send X');

    const stored = await listCommitments({ staleOnly: false });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      text: 'Send X',
      personId: 'per_1',
      remindAt: Date.parse('2026-09-01'),
      staleAfterDays: 14,
    });
  });

  it('an invalid --remind-at date is a validation error via handleError', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ flags: { text: 'Send X', 'remind-at': 'not-a-date' } }),
    );

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.hint).toBeTruthy();
    }
    expect(await listCommitments({ staleOnly: false })).toEqual([]);
  });

  it('missing --text is a validation error', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_INPUT_INVALID');
      expect(result.error.hint).toBeTruthy();
    }
    expect(await listCommitments({ staleOnly: false })).toEqual([]);
  });
});
