import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import folderCreateCommand from '../../../src/commands/folder-create.js';
import type { ClickUpFolder } from '@kb-labs/clickup/contracts';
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

describe('clickup:folder.create', () => {
  it('FC-01: creates folder — exitCode 0, success message', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { space: 'space-1', name: 'My Folder' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.success.length).toBeGreaterThan(0);
    expect(captured.success[0]?.message).toContain('Folder created');
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/v2/space/space-1/folder',
      authorization: 'test-api-key',
      body: { name: 'My Folder' },
    });
  });

  it('FC-02: --json outputs slim folder object', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { space: 'space-1', name: 'My Folder', json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ id: 'folder-1', name: 'My Folder' });
    expect(Object.keys(result as object)).toEqual(['id', 'name']);
  });

  it('FC-02b: --json --full outputs raw folder object', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { space: 'space-1', name: 'My Folder', json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = result as ClickUpFolder;
    expect(raw.lists).toBeDefined();
    expect(raw.orderindex).toBeDefined();
  });

  it('FC-03: missing --space — exitCode 1, error shown', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { name: 'My Folder' } }) as Parameters<typeof folderCreateCommand.execute>[1],
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('FC-04: missing --name — exitCode 1, error shown', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { space: 'space-1' } }) as Parameters<typeof folderCreateCommand.execute>[1],
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('FC-05: API error response — exitCode 1, error shown', async () => {
    server.failNext(500, 'API error', 'ERR_INTERNAL');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { space: 'space-1', name: 'My Folder' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });

  it('FC-06: --dry-run shows intent, HTTP is NOT called', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { space: 'space-1', name: 'My Folder', 'dry-run': true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests).toHaveLength(0);
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('My Folder');
  });
});
