import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import listCreateCommand from '../../../src/commands/list-create.js';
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

describe('clickup:list.create', () => {
  it('LC-01: creates list in folder — exitCode 0, success message', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { folder: 'folder-1', name: 'My List' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.success.length).toBeGreaterThan(0);
    expect(captured.success[0]?.message).toContain('List created');
    expect(server.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/v2/folder/folder-1/list',
      authorization: 'test-api-key',
      body: { name: 'My List' },
    });
  });

  it('LC-02: creates list in space when --space provided', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { space: 'space-1', name: 'My List' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/v2/space/space-1/list',
      authorization: 'test-api-key',
      body: { name: 'My List' },
    });
  });

  it('LC-03: --json outputs slim list object', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { folder: 'folder-1', name: 'My List', json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ id: 'list-1', name: 'My List' });
    expect(Object.keys(result as object)).toEqual(['id', 'name']);
  });

  it('LC-03b: --json --full outputs raw list object', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { folder: 'folder-1', name: 'My List', json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = result as ClickUpList;
    expect(raw.orderindex).toBeDefined();
    expect(raw.taskCount).toBeDefined();
  });

  it('LC-04: missing --name — exitCode 1, error shown', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { folder: 'folder-1' } }) as Parameters<typeof listCreateCommand.execute>[1],
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('LC-05: missing --folder and --space — exitCode 1, error shown', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { name: 'My List' } }) as Parameters<typeof listCreateCommand.execute>[1],
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('LC-06: API error response — exitCode 1, error shown', async () => {
    server.failNext(500, 'API error', 'ERR_INTERNAL');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { folder: 'folder-1', name: 'My List' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });

  it('LC-07: --dry-run shows intent, HTTP is NOT called', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { folder: 'folder-1', name: 'My List', 'dry-run': true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests).toHaveLength(0);
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('My List');
  });
});
