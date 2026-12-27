import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import folderUpdateCommand from '../../../src/commands/folder-update.js';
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

describe('clickup:folder.update', () => {
  it('FU-01: updates folder — exitCode 0, success message', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['folder-1'], flags: { name: 'Updated Folder' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.success.length).toBeGreaterThan(0);
    expect(captured.success[0]?.message).toContain('Folder updated');
    expect(server.requests[0]).toMatchObject({
      method: 'PUT',
      pathname: '/api/v2/folder/folder-1',
      authorization: 'test-api-key',
      body: { name: 'Updated Folder' },
    });
  });

  it('FU-02: --json outputs slim updated folder', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['folder-1'], flags: { name: 'Updated Folder', json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ id: 'folder-1', name: 'Updated Folder' });
    expect(Object.keys(result as object)).toEqual(['id', 'name']);
  });

  it('FU-02b: --json --full outputs raw updated folder', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['folder-1'], flags: { name: 'Updated Folder', json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = result as ClickUpFolder;
    expect(raw.lists).toBeDefined();
    expect(raw.orderindex).toBeDefined();
  });

  it('FU-03: missing folderId argv — exitCode 1, error shown', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: [], flags: { name: 'Updated Folder' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('FU-04: missing --name — exitCode 1, error shown', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['folder-1'], flags: {} }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('FU-05: API error response — exitCode 1, error shown', async () => {
    server.failNext(500, 'API error', 'ERR_INTERNAL');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['folder-1'], flags: { name: 'Updated Folder' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });

  it('FU-06: --dry-run shows intent, HTTP is NOT called', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await folderUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['folder-1'], flags: { name: 'New Name', 'dry-run': true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests).toHaveLength(0);
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('folder-1');
  });
});
