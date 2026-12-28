import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import listTasksCommand from '../../../src/commands/list-tasks.js';
import type { ClickUpTask } from '@kb-labs/clickup/contracts';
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

describe('clickup:list.tasks', () => {
  it('LT-01: lists tasks — exitCode 0, table rendered', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listTasksCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: {} }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.table.length).toBeGreaterThan(0);
    expect(server.requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/v2/list/list-1/task',
      authorization: 'test-api-key',
    });
  });

  it('LT-02: --json outputs slim tasks array', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listTasksCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: { json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(Array.isArray(result)).toBe(true);
    const slim = (result as Array<Record<string, unknown>>)[0]!;
    expect(slim.id).toBe('task-1');
    expect(typeof slim.status).toBe('string');
    expect(slim).toHaveProperty('due_date');
    expect(slim).toHaveProperty('url');
    expect(slim).not.toHaveProperty('assignees');
    expect(slim).not.toHaveProperty('date_created');
  });

  it('LT-02b: --json --full outputs raw tasks array', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listTasksCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: { json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = (result as ClickUpTask[])[0]!;
    expect(typeof raw.status).toBe('object');
    expect(raw.date_created).toBeDefined();
  });

  it('LT-03: empty task list — exitCode 0, info message shown', async () => {
    server.respondWith(() => ({ body: { tasks: [] } }));

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listTasksCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: {} }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.infos.length).toBeGreaterThan(0);
  });

  it('LT-04: missing listId argv — exitCode 1, error shown', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listTasksCommand.execute(
      ctx,
      mockCLIInput({ argv: [], flags: {} }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('LT-05: API error response — exitCode 1, error shown', async () => {
    server.failNext(500, 'API error', 'ERR_INTERNAL');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await listTasksCommand.execute(
      ctx,
      mockCLIInput({ argv: ['list-1'], flags: {} }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });
});
