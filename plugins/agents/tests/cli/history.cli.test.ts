import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import historyCmd from '../../src/cli/commands/history.js';

describe('agent:history CLI command', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-history-'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('lists stored sessions and reports missing session IDs clearly', async () => {
    const manager = new SessionManager(root);
    const created = await manager.createSession({ mode: 'execute', task: 'demo task', agentId: 'orchestrator' });

    const listRes = await historyCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { json: true } } as never,
    );
    expect(listRes).toMatchObject({
      success: true,
      sessions: 1,
      data: [{ sessionId: created.id, changes: 0 }],
    });

    const missingRes = await historyCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'session-id': 'missing-session', json: true } } as never,
    );
    expect(missingRes).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: 'Session not found: missing-session' },
    });
  });
});
