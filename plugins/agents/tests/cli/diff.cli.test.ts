import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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

import diffCmd from '../../src/cli/commands/diff.js';

describe('agent:diff CLI command', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-diff-'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('returns KB_RUNTIME_INPUT_INVALID when --change-id is missing', async () => {
    const res = await diffCmd.execute(createMockContext({ ui: createCapturedUI().ui }), {} as never);
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'Missing required --change-id or --session-id flag' },
    });
  });

  it('computes line-by-line diff from a stored snapshot and reports missing changes', async () => {
    const snapDir = join(root, '.kb', 'agents', 'sessions', 'sess-1', 'snapshots');
    mkdirSync(snapDir, { recursive: true });
    writeFileSync(join(snapDir, 'chg-1.json'), JSON.stringify({
      id: 'chg-1',
      filePath: 'src/index.ts',
      operation: 'replace',
      agentId: 'coder',
      timestamp: Date.now(),
      before: { content: 'const a = 1;\nconst b = 2;' },
      after: { content: 'const a = 1;\nconst b = 3;\nconst c = 4;' },
    }), 'utf8');

    const res = await diffCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'change-id': 'chg-1', json: true } } as never,
    );
    expect(res).toMatchObject({
      success: true,
      changeId: 'chg-1',
      sessionId: 'sess-1',
      data: { diff: { additions: 2, deletions: 1 } },
    });

    const missing = await diffCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'change-id': 'nope', json: true } } as never,
    );
    expect(missing).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'Change not found: nope' },
    });
  });
});
