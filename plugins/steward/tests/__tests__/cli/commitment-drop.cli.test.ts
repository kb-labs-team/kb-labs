import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addCommitment, listCommitments, listEvents } from '../../../src/core/index.js';
import command from '../../../src/commands/commitment-drop.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:commitment.drop', () => {
  it('drops a commitment with a reason', async () => {
    const created = await addCommitment({ text: 'Send X', staleAfterDays: 14 });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ argv: [created.id], flags: { reason: 'No longer relevant' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ id: created.id, text: 'Send X', status: 'dropped' });
    expect(captured.infos[0]?.message).toContain('No longer relevant');

    const stored = await listCommitments({ status: 'dropped', staleOnly: false });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.id).toBe(created.id);

    const events = await listEvents({
      subjectType: 'commitment',
      subjectId: created.id,
      kind: 'commitment.dropped',
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.reason).toBe('No longer relevant');
  });

  it('not found — NOT_FOUND', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ argv: ['missing'], flags: { reason: 'x' } }),
    );

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_RESOURCE_NOT_FOUND');
      expect(result.error.hint).toBeTruthy();
    }
  });

  it('missing --reason is a validation error', async () => {
    const created = await addCommitment({ text: 'Send X', staleAfterDays: 14 });

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: [created.id] }));

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_INPUT_INVALID');
      expect(result.error.hint).toBeTruthy();
    }
    const stored = await listCommitments({ status: 'open', staleOnly: false });
    expect(stored).toHaveLength(1);
  });
});
