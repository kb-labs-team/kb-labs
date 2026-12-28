import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import spaceCreateCommand from '../../../src/commands/space-create.js';
import type { ClickUpSpaceDetail } from '@kb-labs/clickup/contracts';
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

describe('clickup:space.create', () => {
  it('SC-01: creates space — exitCode 0, success message', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await spaceCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { name: 'My Space' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.success.length).toBeGreaterThan(0);
    expect(captured.success[0]?.message).toContain('Space created');
    expect(server.requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
      'GET /api/v2/team',
      'POST /api/v2/team/team-123/space',
    ]);
    expect(server.requests[1]?.body).toMatchObject({ name: 'My Space' });
  });

  it('SC-02: --json outputs slim space object', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await spaceCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { name: 'My Space', json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ id: 'space-1', name: 'My Space' });
    expect(Object.keys(result as object)).toEqual(['id', 'name']);
  });

  it('SC-02b: --json --full outputs raw space object', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await spaceCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { name: 'My Space', json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = result as ClickUpSpaceDetail;
    expect(raw.folders).toBeDefined();
    expect(raw.statuses).toBeDefined();
  });

  it('SC-03: missing --name — exitCode 1, error shown', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await spaceCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: {} }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('SC-04: API error response — exitCode 1, error shown', async () => {
    server.failNext(500, 'API error', 'ERR_INTERNAL');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await spaceCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { name: 'My Space' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });

  it('SC-05: --dry-run shows intent, HTTP is NOT called', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await spaceCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { name: 'My Space', 'dry-run': true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests).toHaveLength(0);
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('My Space');
  });
});
