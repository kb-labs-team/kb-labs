import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import listUpdateCommand from '../../../src/commands/list-update.js';
import type { ClickUpList } from '@kb-labs/clickup/contracts';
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

describe('clickup:list.update', () => {
  it('LU-01: updates list — exitCode 0, success message', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: { name: 'Updated List' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.success.length).toBeGreaterThan(0);
    expect(captured.success[0]?.message).toContain('List updated');
    expect(server.requests[0]).toMatchObject({
      method: 'PUT',
      pathname: '/api/v2/list/list-1',
      authorization: 'test-api-key',
      body: { name: 'Updated List' },
    });
  });

  it('LU-02: --json outputs slim updated list', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: { name: 'Updated List', json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ id: 'list-1', name: 'Updated List' });
    expect(Object.keys(result as object)).toEqual(['id', 'name']);
  });

  it('LU-02b: --json --full outputs raw updated list', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: { name: 'Updated List', json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = result as ClickUpList;
    expect(raw.orderindex).toBeDefined();
    expect(raw.taskCount).toBeDefined();
  });

  it('LU-03: missing listId argv — exitCode 1, error shown', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: [], flags: { name: 'Updated List' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('LU-04: API error response — exitCode 1, error shown', async () => {
    server.failNext(500, 'API error', 'ERR_INTERNAL');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: { name: 'Updated List' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });

  it('LU-05: --dry-run shows intent, HTTP is NOT called', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: { name: 'New Name', 'dry-run': true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests).toHaveLength(0);
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('list-1');
  });
});
