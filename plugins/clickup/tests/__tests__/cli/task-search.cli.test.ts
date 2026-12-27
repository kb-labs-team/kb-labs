import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import taskSearchCommand from '../../../src/commands/task-search.js';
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

describe('clickup:task.search', () => {
  it('TS-01: returns tasks and renders chain', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskSearchCommand.execute(
      ctx,
      mockCLIInput({ argv: ['bug'] }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
      'GET /api/v2/team',
      'GET /api/v2/team/team-123/task',
    ]);
    expect(server.requests[1]?.query.get('query')).toBe('bug');
  });

  it('TS-02: --json outputs slim tasks array', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskSearchCommand.execute(
      ctx,
      mockCLIInput({ argv: ['bug'], flags: { json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(Array.isArray(result)).toBe(true);
    const slim = (result as Array<Record<string, unknown>>)[0]!;
    expect(slim.id).toBe('task-001');
    expect(typeof slim.status).toBe('string');
    expect(slim).toHaveProperty('due_date');
    expect(slim).toHaveProperty('url');
    expect(slim).not.toHaveProperty('assignees');
    expect(slim).not.toHaveProperty('date_created');
  });

  it('TS-02b: --json --full outputs raw tasks array', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskSearchCommand.execute(
      ctx,
      mockCLIInput({ argv: ['bug'], flags: { json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = (result as ClickUpTask[])[0]!;
    expect(typeof raw.status).toBe('object');
    expect(raw.date_created).toBeDefined();
  });

  it('TS-03: empty results prints info message', async () => {
    server.respondWith((req) => {
      if (req.pathname === '/api/v2/team/team-123/task') {
        return { body: { tasks: [] } };
      }
      return undefined;
    });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskSearchCommand.execute(
      ctx,
      mockCLIInput({ argv: ['nothing'] }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.infos.length).toBeGreaterThan(0);
  });

  it('TS-04: API error returns exitCode 1', async () => {
    server.failNext(401, 'Unauthorized', 'OAUTH_019');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskSearchCommand.execute(
      ctx,
      mockCLIInput({ argv: [] }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });
});
