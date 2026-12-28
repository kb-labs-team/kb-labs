import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addCommitment, listCommitments, listEvents } from '../../../src/core/index.js';
import command from '../../../src/commands/commitment-done.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:commitment.done', () => {
  it('marks a commitment done', async () => {
    const created = await addCommitment({ text: 'Send X', staleAfterDays: 14 });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: [created.id] }));

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ id: created.id, text: 'Send X', status: 'done' });
    expect(captured.infos[0]?.message).toContain('Send X');

    const stored = await listCommitments({ status: 'done', staleOnly: false });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.id).toBe(created.id);

    const events = await listEvents({
      subjectType: 'commitment',
      subjectId: created.id,
      kind: 'commitment.done',
    });
    expect(events).toHaveLength(1);
  });

  it('not found — NOT_FOUND', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: ['missing'] }));

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_RESOURCE_NOT_FOUND');
      expect(result.error.hint).toBeTruthy();
    }
  });

  it('missing id is a validation error', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: [] }));

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_INPUT_INVALID');
      expect(result.error.hint).toBeTruthy();
    }
    expect(await listCommitments({ staleOnly: false })).toEqual([]);
  });
});
