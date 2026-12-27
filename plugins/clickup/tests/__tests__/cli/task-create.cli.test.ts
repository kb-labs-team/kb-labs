import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import taskCreateCommand from '../../../src/commands/task-create.js';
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

describe('clickup:task.create', () => {
  it('TC-01: creates a task and prints success', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { list: 'list-1', name: 'My Task' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.success.length).toBeGreaterThan(0);
    expect(captured.success[0]?.message).toContain('Task created');
    expect(server.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/v2/list/list-1/task',
      authorization: 'test-api-key',
      body: { name: 'My Task' },
    });
  });

  it('TC-02: --json outputs slim task object', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { list: 'list-1', name: 'My Task', json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const slim = result as Record<string, unknown>;
    expect(slim.id).toBe('task-001');
    expect(typeof slim.status).toBe('string');
    expect(slim).not.toHaveProperty('date_created');
    expect(slim).not.toHaveProperty('assignees');
  });

  it('TC-02b: --json --full outputs raw task object', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { list: 'list-1', name: 'My Task', json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = result as ClickUpTask;
    expect(typeof raw.status).toBe('object');
    expect(raw.date_created).toBeDefined();
  });

  it('TC-03: missing --list returns exitCode 1', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { name: 'My Task' } }) as Parameters<typeof taskCreateCommand.execute>[1],
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('TC-04: missing --name returns exitCode 1', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { list: 'list-1' } }) as Parameters<typeof taskCreateCommand.execute>[1],
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('TC-08: --dry-run shows intent, HTTP is NOT called', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { list: 'list-1', name: 'My Task', 'dry-run': true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests).toHaveLength(0);
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('My Task');
  });

  it('TC-05: API error returns exitCode 1', async () => {
    server.failNext(500, 'API error', 'ERR_INTERNAL');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { list: 'list-1', name: 'My Task' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });
});
