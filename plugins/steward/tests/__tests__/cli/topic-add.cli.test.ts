import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { listTopics } from '../../../src/core/index.js';
import command from '../../../src/commands/topic-add.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:topic.add', () => {
  it('registers a topic with parsed aliases', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ flags: { name: 'frontend', aliases: 'фронт,фронтенд,front-end' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({
      name: 'frontend',
      aliases: ['фронт', 'фронтенд', 'front-end'],
    });
    expect(captured.infos[0]?.message).toContain('frontend');

    const topics = await listTopics();
    expect(topics).toHaveLength(1);
    expect(topics[0]).toMatchObject({
      name: 'frontend',
      aliases: ['фронт', 'фронтенд', 'front-end'],
    });
  });

  it('missing --name is a validation error', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_INPUT_INVALID');
      expect(result.error.hint).toBeTruthy();
    }
    expect(await listTopics()).toEqual([]);
  });
});
