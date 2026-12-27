import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import taskCommentAddCommand from '../../../src/commands/task-comment-add.js';
import type { ClickUpComment } from '@kb-labs/clickup/contracts';
import { mockComment, mockCommentCreateResult } from '../helpers/fixtures.js';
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

describe('clickup:task comments add', () => {
  it('TCA-01: adds a comment and prints success', async () => {
    server.respondWith(() => ({ body: mockComment }));

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentAddCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { text: 'Hello world' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.success.length).toBeGreaterThan(0);
    expect(captured.success[0]?.message).toContain('Comment added');
    expect(server.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/v2/task/task-001/comment',
      authorization: 'test-api-key',
      body: { comment_text: 'Hello world', notify_all: false },
    });
  });

  it('TCA-02: --json outputs slim comment object when API returns the sparse create-comment shape', async () => {
    // ClickUp's real POST /task/{id}/comment response has no `user`/`comment_text`/`resolved` —
    // regression test for INTERNAL_ERROR: "Cannot read properties of undefined (reading 'username')"
    server.respondWith(() => ({ body: mockCommentCreateResult }));

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentAddCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { text: 'Hello world', json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const slim = result as Record<string, unknown>;
    expect(slim.id).toBe('comment-1');
    expect(slim).not.toHaveProperty('user');
    expect(slim).not.toHaveProperty('resolved');
    expect(slim).not.toHaveProperty('comment');
  });

  it('TCA-02b: --json outputs slim comment object including user when API returns it', async () => {
    server.respondWith(() => ({ body: mockComment }));

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentAddCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { text: 'Hello world', json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const slim = result as Record<string, unknown>;
    expect(slim.id).toBe('comment-1');
    expect(typeof slim.user).toBe('string');
    expect(slim).not.toHaveProperty('resolved');
    expect(slim).not.toHaveProperty('comment');
  });

  it('TCA-02c: --json --full outputs raw comment object', async () => {
    server.respondWith(() => ({ body: mockComment }));

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentAddCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { text: 'Hello world', json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = result as ClickUpComment;
    expect(typeof raw.user).toBe('object');
    expect(raw.resolved).toBeDefined();
  });

  it('TCA-03: missing taskId returns exitCode 1', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentAddCommand.execute(
      ctx,
      mockCLIInput({ argv: [], flags: { text: 'Hello world' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('TCA-04: missing --text returns exitCode 1', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentAddCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: {} }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('TCA-05: API error returns exitCode 1', async () => {
    server.failNext(500, 'API error', 'ERR_INTERNAL');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentAddCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { text: 'Hello world' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });

  it('TCA-06: --dry-run shows intent, HTTP is NOT called', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCommentAddCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { text: 'Hello', 'dry-run': true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests).toHaveLength(0);
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('task-001');
  });
});
