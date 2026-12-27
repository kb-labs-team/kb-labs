import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addCommitment, listCommitments, listEvents } from '../../../src/core/index.js';
import command from '../../../src/commands/commitment-snooze.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:commitment.snooze', () => {
  it('snoozes a commitment, parsing the ISO date', async () => {
    const created = await addCommitment({ text: 'Send X', staleAfterDays: 14 });
    const expectedUntil = Date.parse('2026-09-15');

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ argv: [created.id], flags: { until: '2026-09-15', reason: 'Waiting on client' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({
      id: created.id,
      text: 'Send X',
      status: 'open',
      snoozedUntil: expectedUntil,
    });
    expect(captured.infos[0]?.message).toContain('Send X');

    const stored = await listCommitments({ staleOnly: false });
    expect(stored[0]?.snoozedUntil).toBe(expectedUntil);

    const events = await listEvents({
      subjectType: 'commitment',
      subjectId: created.id,
      kind: 'commitment.rescheduled',
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.reason).toBe('Waiting on client');
  });

  it('not found — NOT_FOUND', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ argv: ['missing'], flags: { until: '2026-09-15' } }),
    );

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_RESOURCE_NOT_FOUND');
      expect(result.error.hint).toBeTruthy();
    }
  });

  it('missing --until is a validation error', async () => {
    const created = await addCommitment({ text: 'Send X', staleAfterDays: 14 });

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: [created.id] }));

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_INPUT_INVALID');
      expect(result.error.hint).toBeTruthy();
    }
    const stored = await listCommitments({ staleOnly: false });
    expect(stored[0]?.snoozedUntil).toBeUndefined();
  });
});
