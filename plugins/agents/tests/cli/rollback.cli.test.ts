import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import rollbackCmd from '../../src/cli/commands/rollback.js';

describe('agent:rollback CLI command', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-rollback-'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects missing --session-id in both JSON and human modes', async () => {
    const jsonRes = await rollbackCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { json: true } } as never,
    );
    expect(jsonRes).toEqual({ success: false, error: 'Missing --session-id' });

    const humanRes = await rollbackCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: {} } as never,
    );
    expect(humanRes).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: 'Missing --session-id' },
    });
  });

  it('reports zero changes cleanly when a session has no recorded mutations', async () => {
    writeFileSync(join(root, 'keep.txt'), 'safe', 'utf8');
    const res = await rollbackCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'session-id': 'empty-session', json: true } } as never,
    );
    expect(res).toEqual({ success: true, rolledBack: 0, message: 'No changes to rollback' });
  });
});
