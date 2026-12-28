import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { listProjects } from '../../../src/core/index.js';
import command from '../../../src/commands/project-add.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:project.add', () => {
  it('creates a project and prints a confirmation', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: { name: 'Acme API' } }));

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ name: 'Acme API', status: 'active' });
    expect(captured.infos[0]?.message).toContain('Acme API');

    const projects = await listProjects({});
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ name: 'Acme API', status: 'active' });
  });

  it('--json emits a structured result', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: { name: 'Acme API', json: true } }));

    expect(result).toMatchObject({ name: 'Acme API', status: 'active' });
    expect(result).toHaveProperty('id');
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
    expect(await listProjects({})).toEqual([]);
  });
});
