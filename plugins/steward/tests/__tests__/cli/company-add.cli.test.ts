import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupTestPlatform,
  mockCLIInput,
  createCapturedUI,
  createMockContext,
} from '@kb-labs/sdk/testing';
import { listCompanies } from '../../../src/core/index.js';
import command from '../../../src/commands/company-add.js';

let cleanup: () => void;

beforeEach(() => {
  cleanup = setupTestPlatform().cleanup;
});

afterEach(() => {
  cleanup();
});

describe('steward:company.add', () => {
  it('adds a company', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await command.execute(ctx, mockCLIInput({ flags: { name: 'Acme Corp' } }));

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ name: 'Acme Corp' });
    expect(captured.infos[0]?.message).toContain('Acme Corp');

    const companies = await listCompanies();
    expect(companies).toHaveLength(1);
    expect(companies[0]?.name).toBe('Acme Corp');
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
    expect(await listCompanies()).toEqual([]);
  });
});
