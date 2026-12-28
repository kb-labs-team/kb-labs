import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import taskCommentListCommand from '../../../src/commands/task-comment-list.js';
import type { ClickUpComment } from '@kb-labs/clickup/contracts';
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

describe('clickup:task comments list', () => {
  it('TCL-01: lists comments and renders chain', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentListCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'] }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/v2/task/task-001/comment',
      authorization: 'test-api-key',
    });
  });

  it('TCL-02: --json outputs slim comments array', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentListCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(Array.isArray(result)).toBe(true);
    const slim = (result as Array<Record<string, unknown>>)[0]!;
    expect(slim.id).toBe('comment-1');
    expect(typeof slim.user).toBe('string');
    expect(slim).not.toHaveProperty('resolved');
    expect(slim).not.toHaveProperty('comment');
  });

  it('TCL-02b: --json --full outputs raw comments array', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentListCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = (result as ClickUpComment[])[0]!;
    expect(typeof raw.user).toBe('object');
    expect(raw.resolved).toBeDefined();
  });

  it('TCL-03: empty comments prints info message', async () => {
    server.respondWith(() => ({ body: { comments: [] } }));

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentListCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'] }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.infos.length).toBeGreaterThan(0);
  });

  it('TCL-04: missing taskId returns exitCode 1', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentListCommand.execute(
      ctx,
      mockCLIInput({ argv: [] }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('TCL-05: API error returns exitCode 1', async () => {
    server.failNext(401, 'Unauthorized', 'OAUTH_019');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentListCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'] }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });
});
