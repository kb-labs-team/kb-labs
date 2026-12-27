import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addEvent } from '../../../src/core/index.js';
import command from '../../../src/commands/event-list.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:event.list', () => {
  it('reads the history log for a subject', async () => {
    await addEvent({
      subjectType: 'project',
      subjectId: 'prj_1',
      kind: 'note',
      text: 'hi',
    });
    await addEvent({
      subjectType: 'person',
      subjectId: 'per_1',
      kind: 'note',
      text: 'other',
    });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ flags: { 'subject-type': 'project', 'subject-id': 'prj_1' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject([{ subjectType: 'project', subjectId: 'prj_1', text: 'hi' }]);
    expect(captured.chain[0]).toHaveLength(1);
  });

  it('prints a friendly message with no events', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    await command.execute(ctx, mockCLIInput({ flags: {} }));

    expect(captured.infos[0]?.message).toMatch(/no events/i);
  });
});
