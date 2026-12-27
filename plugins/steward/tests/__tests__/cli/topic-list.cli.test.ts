import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addTopic } from '../../../src/core/index.js';
import command from '../../../src/commands/topic-list.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:topic.list', () => {
  it('lists the topic dictionary', async () => {
    await addTopic({ name: 'frontend', aliases: [] });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).not.toHaveProperty('ok');
    expect(captured.chain[0]).toHaveLength(1);
  });

  it('prints a friendly message with no topics', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    await command.execute(ctx, mockCLIInput({ flags: {} }));

    expect(captured.infos[0]?.message).toMatch(/no topics/i);
  });
});
