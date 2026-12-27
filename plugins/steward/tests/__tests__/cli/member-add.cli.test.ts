import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { listMembers } from '../../../src/core/index.js';
import command from '../../../src/commands/member-add.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:member.add', () => {
  it('links a person to a project with a role and priority', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ flags: { person: 'per_1', project: 'prj_1', role: 'lead', priority: 0 } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({
      personId: 'per_1',
      projectId: 'prj_1',
      role: 'lead',
      priority: 0,
    });
    expect(captured.infos[0]?.message).toContain('lead');

    const members = await listMembers('prj_1');
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ personId: 'per_1', projectId: 'prj_1', role: 'lead', priority: 0 });
  });

  it('missing --person/--project/--role is a validation error', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_INPUT_INVALID');
      expect(result.error.hint).toBeTruthy();
    }
    expect(await listMembers('prj_1')).toEqual([]);
  });
});
