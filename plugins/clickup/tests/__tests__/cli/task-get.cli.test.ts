import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import taskGetCommand from '../../../src/commands/task-get.js';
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

describe('clickup:task.get', () => {
  it('TG-01: retrieves task and renders sideBox', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskGetCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'] }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests.map((r) => `${r.method} ${r.pathname}`)).toEqual(
      expect.arrayContaining(['GET /api/v2/task/task-001', 'GET /api/v2/task/task-001/comment']),
    );
  });

  it('TG-02: --json outputs slim task object', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskGetCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const slim = result as Record<string, unknown>;
    expect(slim.id).toBe('task-001');
    expect(slim.status).toBe('open');
    expect(slim).toHaveProperty('description');
    expect(slim).toHaveProperty('due_date');
    expect(slim).toHaveProperty('url');
    expect(slim).not.toHaveProperty('comments');
    expect(slim).not.toHaveProperty('task');
  });

  it('TG-02b: --json --full outputs { task, comments }', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskGetCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ task: { id: 'task-001' } });
  });

  it('TG-03: missing taskId returns exitCode 1', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskGetCommand.execute(
      ctx,
      mockCLIInput({ argv: [] }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('TG-04: API error returns exitCode 1', async () => {
    server.failNext(404, 'Not found', 'ITEM_015');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskGetCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'] }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });
});
