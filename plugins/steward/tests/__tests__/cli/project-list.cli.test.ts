import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addProject } from '../../../src/core/index.js';
import command from '../../../src/commands/project-list.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:project.list', () => {
  it('lists projects and forwards the status filter', async () => {
    const active = await addProject({ name: 'Acme API', status: 'active' });
    await addProject({ name: 'Old API', status: 'paused' });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: { status: 'active' } }));

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject([{ id: active.id, name: 'Acme API', status: 'active' }]);
    expect(captured.chain[0]).toHaveLength(1);
  });

  it('prints a friendly message when there are no projects', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    await command.execute(ctx, mockCLIInput({ flags: {} }));

    expect(captured.infos[0]?.message).toMatch(/no projects/i);
  });

  it('--json emits the raw array', async () => {
    const project = await addProject({ name: 'Acme API', status: 'active' });

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: { json: true } }));

    expect(result).toMatchObject([{ id: project.id }]);
  });
});
