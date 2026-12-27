import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addPerson, getPerson } from '../../../src/core/index.js';
import command from '../../../src/commands/person-update.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:person.update', () => {
  it('updates a contact and forwards parsed topics', async () => {
    const { person } = await addPerson({ name: 'Ivanov', contacts: [], globalTopics: ['frontend'] });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ argv: [person.id], flags: { topics: 'backend' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ id: person.id, name: 'Ivanov', globalTopics: ['backend'] });
    expect(captured.infos[0]?.message).toContain('Ivanov');

    const updated = await getPerson(person.id);
    expect(updated?.globalTopics).toEqual(['backend']);
  });

  it('not found — NOT_FOUND', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ argv: ['missing'], flags: { name: 'X' } }));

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
