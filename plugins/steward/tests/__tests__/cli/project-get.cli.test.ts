import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addProject } from '../../../src/core/index.js';
import command from '../../../src/commands/project-get.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:project.get', () => {
  it('returns the project card', async () => {
    const project = await addProject({ name: 'Acme API', status: 'active' });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: [project.id] }));

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ project: { id: project.id, name: 'Acme API' }, resources: [], members: [] });
    expect(captured.infos[0]?.message).toContain('Acme API');
  });

  it('--json emits the full card', async () => {
    const project = await addProject({ name: 'Acme API', status: 'active' });

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: [project.id], flags: { json: true } }));

    expect(result).toMatchObject({ project: { id: project.id } });
  });

  it('not found — NOT_FOUND, exitOk false', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: ['missing'] }));

    expect(result).toHaveProperty('ok', false);
    if ('error' in result) {
      expect(result.error.code).toBe('KB_RUNTIME_RESOURCE_NOT_FOUND');
      expect(result.error.hint).toBeTruthy();
    }
  });

  it('missing idOrName is a validation error', async () => {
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
