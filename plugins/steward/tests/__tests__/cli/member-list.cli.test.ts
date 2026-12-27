import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addMember } from '../../../src/core/index.js';
import command from '../../../src/commands/member-list.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:member.list', () => {
  it('lists members of a project', async () => {
    await addMember({ personId: 'per_1', projectId: 'prj_1', role: 'lead', priority: 0 });
    await addMember({ personId: 'per_2', projectId: 'prj_2', role: 'dev', priority: 1 });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: ['prj_1'] }));

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject([{ personId: 'per_1', projectId: 'prj_1', role: 'lead' }]);
    expect(captured.chain[0]).toHaveLength(1);
  });

  it('missing projectId is a validation error', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: [] }));

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_INPUT_INVALID');
      expect(result.error.hint).toBeTruthy();
    }
  });
});
