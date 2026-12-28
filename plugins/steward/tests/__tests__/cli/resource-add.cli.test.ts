import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { listResources } from '../../../src/core/index.js';
import command from '../../../src/commands/resource-add.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:resource.add', () => {
  it('attaches a resource to a project', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ argv: ['prj_1'], flags: { type: 'repo', label: 'Repo', url: 'https://example.com' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({
      projectId: 'prj_1',
      type: 'repo',
      label: 'Repo',
      url: 'https://example.com',
    });
    expect(captured.infos[0]?.message).toContain('Repo');

    const stored = await listResources('prj_1');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ type: 'repo', label: 'Repo', url: 'https://example.com' });
  });

  it('missing projectId/type/label is a validation error', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: [] }));

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_INPUT_INVALID');
      expect(result.error.hint).toBeTruthy();
    }
    expect(await listResources('prj_1')).toEqual([]);
  });

  it('requires at least one of --url/--content', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ argv: ['prj_1'], flags: { type: 'repo', label: 'Repo' } }),
    );

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_INPUT_INVALID');
      expect(result.error.hint).toBeTruthy();
    }
    expect(await listResources('prj_1')).toEqual([]);
  });
});
