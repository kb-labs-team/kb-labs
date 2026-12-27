import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addMember, addPerson } from '../../../src/core/index.js';
import command from '../../../src/commands/who.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:who', () => {
  it('finds candidates for a topic, forwarding the project scope', async () => {
    const { person } = await addPerson({ name: 'Ivanov', contacts: [], globalTopics: ['frontend'] });
    await addMember({
      personId: person.id,
      projectId: 'prj_1',
      role: 'lead',
      topics: ['frontend'],
      priority: 0,
    });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: ['frontend'], flags: { project: 'prj_1' } }));

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject([
      {
        person: { id: person.id, name: 'Ivanov' },
        source: 'project',
        priority: 0,
      },
    ]);
    expect(captured.chain[0]).toHaveLength(1);
  });

  it('prints a friendly message when nobody matches', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    await command.execute(ctx, mockCLIInput({ argv: ['grafana'] }));

    expect(captured.infos[0]?.message).toMatch(/nobody found/i);
  });

  it('missing topic is a validation error', async () => {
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
