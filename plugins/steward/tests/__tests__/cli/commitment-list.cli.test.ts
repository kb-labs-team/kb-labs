import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addCommitment } from '../../../src/core/index.js';
import command from '../../../src/commands/commitment-list.js';

const DAY_MS = 24 * 60 * 60 * 1000;

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:commitment.list', () => {
  it('lists commitments and forwards --stale-only', async () => {
    const stale = await addCommitment({
      text: 'Send X',
      staleAfterDays: 14,
      remindAt: Date.now() - DAY_MS,
    });
    await addCommitment({
      text: 'Fresh',
      staleAfterDays: 14,
      remindAt: Date.now() + DAY_MS,
    });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: { 'stale-only': true } }));

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject([{ id: stale.id, text: 'Send X' }]);
    expect(captured.chain[0]).toHaveLength(1);
  });

  it('defaults staleOnly to false', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const emptyResult = await command.execute(ctx, mockCLIInput({ flags: {} }));

    expect(emptyResult).toEqual([]);
    expect(captured.infos[0]?.message).toMatch(/nothing here/i);

    await addCommitment({
      text: 'Fresh',
      staleAfterDays: 14,
      remindAt: Date.now() + DAY_MS,
    });

    const next = createCapturedUI();
    const result = await command.execute(createMockContext({ ui: next.ui }), mockCLIInput({ flags: {} }));

    expect(result).not.toHaveProperty('ok');
    expect(next.captured.chain[0]).toHaveLength(1);
  });
});
