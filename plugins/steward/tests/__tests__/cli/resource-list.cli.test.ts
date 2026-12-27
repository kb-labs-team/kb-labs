import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addResource } from '../../../src/core/index.js';
import command from '../../../src/commands/resource-list.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:resource.list', () => {
  it('lists resources for a project', async () => {
    await addResource({ projectId: 'prj_1', type: 'repo', label: 'Repo', url: 'https://x' });
    await addResource({ projectId: 'prj_2', type: 'doc', label: 'Other', url: 'https://y' });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: ['prj_1'] }));

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject([{ projectId: 'prj_1', type: 'repo', label: 'Repo', url: 'https://x' }]);
    expect(captured.chain[0]).toHaveLength(1);
  });

  it('prints a friendly message with no resources', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    await command.execute(ctx, mockCLIInput({ argv: ['prj_1'] }));

    expect(captured.infos[0]?.message).toMatch(/no resources/i);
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
