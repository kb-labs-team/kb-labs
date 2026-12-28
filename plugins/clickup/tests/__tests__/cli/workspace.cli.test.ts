import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import workspaceCommand from '../../../src/commands/workspace.js';
import type { ClickUpWorkspace } from '@kb-labs/clickup/contracts';
import { startClickUpLoopbackServer, type LoopbackClickUpServer } from '../helpers/loopback-server.js';

let server: LoopbackClickUpServer;

beforeAll(async () => {
  server = await startClickUpLoopbackServer();
});

afterAll(async () => {
  await server.stop();
});

beforeEach(() => {
  server.reset();
});

describe('clickup:workspace', () => {
  it('W-01: shows workspace hierarchy — exitCode 0, info rendered', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await workspaceCommand.execute(
      ctx,
      mockCLIInput({ flags: {} }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.infos.length).toBeGreaterThan(0);
    expect(server.requests.map((r) => `${r.method} ${r.pathname}`)).toEqual(
      expect.arrayContaining([
        'GET /api/v2/team',
        'GET /api/v2/team/team-123/space',
        'GET /api/v2/space/space-1/folder',
        'GET /api/v2/space/space-1/list',
        'GET /api/v2/folder/folder-1/list',
      ]),
    );
    expect(server.requests.every((r) => r.authorization === 'test-api-key')).toBe(true);
  });

  it('W-02: --json outputs compact workspace object', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await workspaceCommand.execute(
      ctx,
      mockCLIInput({ flags: { json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ id: 'team-123', name: 'My Workspace' });
    expect((result as ClickUpWorkspace).spaces).toBeDefined();
  });

  it('W-03: --json --full outputs full workspace object', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await workspaceCommand.execute(
      ctx,
      mockCLIInput({ flags: { json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ id: 'team-123', name: 'My Workspace' });
  });

  it('W-04: API error response — exitCode 1, error shown', async () => {
    server.failNext(500, 'API error', 'ERR_INTERNAL');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await workspaceCommand.execute(
      ctx,
      mockCLIInput({ flags: {} }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });
});
