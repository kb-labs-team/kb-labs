import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import spaceUpdateCommand from '../../../src/commands/space-update.js';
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

describe('clickup:space.update', () => {
  it('SU-01: updates space — exitCode 0, success message', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await spaceUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['space-1'], flags: { name: 'Updated Space' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.success.length).toBeGreaterThan(0);
    expect(captured.success[0]?.message).toContain('Space updated');
    expect(server.requests[0]).toMatchObject({
      method: 'PUT',
      pathname: '/api/v2/space/space-1',
      authorization: 'test-api-key',
    });
  });

  it('SU-02: --json outputs slim updated space', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await spaceUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['space-1'], flags: { name: 'Updated Space', json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ id: 'space-1', name: 'Updated Space' });
    expect(Object.keys(result as object)).toEqual(['id', 'name']);
  });

  it('SU-02b: --json --full outputs raw updated space', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await spaceUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['space-1'], flags: { name: 'Updated Space', json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = result as ClickUpSpaceDetail;
    expect(raw.folders).toBeDefined();
    expect(raw.statuses).toBeDefined();
  });

  it('SU-03: missing spaceId argv — exitCode 1, error shown', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await spaceUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: [], flags: { name: 'Updated Space' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('SU-04: API error response — exitCode 1, error shown', async () => {
    server.failNext(500, 'API error', 'ERR_INTERNAL');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await spaceUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['space-1'], flags: { name: 'Updated Space' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });

  it('SU-05: --dry-run shows intent, HTTP is NOT called', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await spaceUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['space-1'], flags: { name: 'New Name', 'dry-run': true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests).toHaveLength(0);
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('space-1');
  });
});
