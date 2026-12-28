import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addCommitment, addEvent } from '../../../src/core/index.js';
import command from '../../../src/commands/review.js';

const DAY_MS = 24 * 60 * 60 * 1000;

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('steward:review', () => {
  it('summarizes stale/upcoming commitments and backup health', async () => {
    vi.useFakeTimers();
    const baseTime = Date.parse('2026-09-01T12:00:00Z');
    vi.setSystemTime(baseTime);

    await addEvent({ subjectType: 'project', subjectId: 'global', kind: 'export.completed' });
    vi.setSystemTime(baseTime + 2 * DAY_MS);

    await addCommitment({
      text: 'Overdue',
      staleAfterDays: 14,
      remindAt: Date.now() - DAY_MS,
    });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ lastBackupDaysAgo: 2 });
    expect(captured.infos[0]?.message).toContain('2d ago');
    expect(captured.chain[0]).toHaveLength(1);
  });

  it('reports "never" when no backup has run', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).toMatchObject({ lastBackupDaysAgo: null });
    expect(captured.infos[0]?.message).toMatch(/never/i);
  });

  it('--json emits the full review object', async () => {
    await addEvent({ subjectType: 'project', subjectId: 'global', kind: 'export.completed' });

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: { json: true } }));

    expect(result).toMatchObject({ lastBackupDaysAgo: 0 });
  });
});
