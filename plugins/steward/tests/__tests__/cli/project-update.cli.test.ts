import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addProject, getProject, listEvents } from '../../../src/core/index.js';
import command from '../../../src/commands/project-update.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:project.update', () => {
  it('updates a project', async () => {
    const created = await addProject({ name: 'Acme API', status: 'active' });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ argv: [created.id], flags: { status: 'paused' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ id: created.id, name: 'Acme API', status: 'paused' });
    expect(captured.infos[0]?.message).toContain('paused');

    const card = await getProject(created.id);
    expect(card?.project.status).toBe('paused');

    const events = await listEvents({
      subjectType: 'project',
      subjectId: created.id,
      kind: 'project.status_changed',
    });
    expect(events).toHaveLength(1);
  });

  it('not found — NOT_FOUND', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: ['missing'], flags: { status: 'paused' } }));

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
  });
});
