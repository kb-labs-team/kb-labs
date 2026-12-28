import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import taskUpdateCommand from '../../../src/commands/task-update.js';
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

describe('clickup:task.update', () => {
  it('TU-01: updates a task and prints success', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { name: 'Updated Task' } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.success.length).toBeGreaterThan(0);
    expect(captured.success[0]?.message).toContain('Task updated');
    expect(server.requests[0]).toMatchObject({
      method: 'PUT',
      pathname: '/api/v2/task/task-001',
      authorization: 'test-api-key',
      body: { name: 'Updated Task' },
    });
  });

  it('TU-02: --json outputs slim updated task', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { name: 'Updated Task', json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const slim = result as Record<string, unknown>;
    expect(slim.id).toBe('task-001');
    expect(typeof slim.status).toBe('string');
    expect(slim).not.toHaveProperty('date_created');
    expect(slim).not.toHaveProperty('assignees');
  });

  it('TU-02b: --json --full outputs raw updated task', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { name: 'Updated Task', json: true, full: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    const raw = result as ClickUpTask;
    expect(typeof raw.status).toBe('object');
    expect(raw.date_created).toBeDefined();
  });

  it('TU-03: missing taskId returns exitCode 1', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: [] }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('TU-05: --dry-run shows intent, HTTP is NOT called', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { name: 'New Name', 'dry-run': true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests).toHaveLength(0);
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('task-001');
  });

  it('TU-04: API error returns exitCode 1', async () => {
    server.failNext(403, 'Forbidden', 'OAUTH_027');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskUpdateCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { status: 'done' } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });
});
