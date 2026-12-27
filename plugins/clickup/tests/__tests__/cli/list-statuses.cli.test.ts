import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import listStatusesCommand from '../../../src/commands/list-statuses.js';
import type { ClickUpStatus } from '@kb-labs/clickup/contracts';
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

describe('clickup:list.statuses', () => {
  it('LS-01: lists statuses — exitCode 0, table rendered', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listStatusesCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: {} }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.table.length).toBeGreaterThan(0);
    expect(server.requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/v2/list/list-1',
      authorization: 'test-api-key',
    });
  });

  it('LS-02: --json outputs slim statuses array', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listStatusesCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: { json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(Array.isArray(result)).toBe(true);
    const slim = (result as Array<Record<string, unknown>>)[0];
    expect(slim).toMatchObject({ status: 'open', type: 'open', color: '#000000' });
    expect(slim).not.toHaveProperty('id');
    expect(slim).not.toHaveProperty('orderindex');
  });

  it('LS-02b: --json --full outputs raw statuses array', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listStatusesCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: { json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = (result as ClickUpStatus[])[0]!;
    expect(raw.id).toBeDefined();
    expect(raw.orderindex).toBeDefined();
  });

  it('LS-03: missing listId argv — exitCode 1, error shown', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listStatusesCommand.execute(
      ctx,
      mockCLIInput({ argv: [], flags: {} }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('LS-04: API error response — exitCode 1, error shown', async () => {
    server.failNext(500, 'API error', 'ERR_INTERNAL');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listStatusesCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: {} }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });
});
