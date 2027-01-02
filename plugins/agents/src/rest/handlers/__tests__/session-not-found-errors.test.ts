import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PluginError, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { getSettingsHandler } from '../model-settings-handler.js';
import { contextHandler } from '../session-context-handler.js';
import declineSessionPlanHandler from '../decline-session-plan-handler.js';
import getFileDiffHandler from '../get-file-diff-handler.js';
import { organizeHandler } from '../session-organization-handler.js';

function makeContext(cwd: string): PluginContextV3 {
  return {
    cwd,
    host: 'rest',
    actor: { kind: 'local', id: 'local-admin' },
    platform: {
      logger: new NoOpLogger(),
    },
  } as unknown as PluginContextV3;
}

describe('agents REST handlers return KB_RUNTIME_RESOURCE_NOT_FOUND for missing sessions', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kb-agents-404-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const input = (params: Record<string, string>): RestInput => ({
    params,
    query: {},
    headers: {},
    body: { revision: 'rev-1', name: 'Renamed' },
  });

  it('throws agentSessionNotFound PluginError across all 5 handlers', async () => {
    const ctx = makeContext(dir);

    for (const run of [
      () => getSettingsHandler.execute(ctx, input({ sessionId: 'missing-session' })),
      () => contextHandler.execute(ctx, input({ sessionId: 'missing-session' })),
      () => declineSessionPlanHandler.execute(ctx, input({ sessionId: 'missing-session' })),
      () => getFileDiffHandler.execute(ctx, input({ sessionId: 'missing-session', changeId: 'chg-1' })),
      () => organizeHandler.execute(ctx, input({ sessionId: 'missing-session' })),
    ]) {
      await expect(run()).rejects.toSatisfy((err: unknown) => (
        err instanceof PluginError && err.code === 'KB_RUNTIME_RESOURCE_NOT_FOUND'
      ));
    }
  });
});
