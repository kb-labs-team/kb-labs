import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { addPerson, listPeople } from '../../../src/core/index.js';
import command from '../../../src/commands/person-add.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:person.add', () => {
  it('adds a person and forwards parsed topics', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(
      ctx,
      mockCLIInput({ flags: { name: 'Ivanov', topics: 'frontend, architecture' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({
      person: { name: 'Ivanov', contacts: [], globalTopics: ['frontend', 'architecture'] },
      possibleDuplicates: [],
    });
    expect(captured.infos[0]?.message).toContain('Ivanov');
    expect(captured.warnings).toEqual([]);

    const people = await listPeople();
    expect(people).toHaveLength(1);
    expect(people[0]?.globalTopics).toEqual(['frontend', 'architecture']);
  });

  it('warns (not errors) on a possible duplicate', async () => {
    await addPerson({ name: 'Ivanov', contacts: [], globalTopics: [] });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: { name: 'Ivanov' } }));

    expect(result).not.toHaveProperty('ok');
    expect(captured.warnings.length).toBeGreaterThan(0);
    expect(captured.errors).toEqual([]);
    expect(await listPeople()).toHaveLength(2);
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
    expect(await listPeople()).toEqual([]);
  });
});
