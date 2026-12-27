import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import taskDeleteCommand from '../../../src/commands/task-delete.js';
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

describe('clickup:task.delete', () => {
  it('TD-01: deletes a task with --yes and prints success', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskDeleteCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { yes: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(captured.success.length).toBeGreaterThan(0);
    expect(captured.success[0]?.message).toContain('task-001');
    expect(server.requests[0]).toMatchObject({
      method: 'DELETE',
      pathname: '/api/v2/task/task-001',
      authorization: 'test-api-key',
    });
  });

  it('TD-02: --json outputs { deleted, taskId }', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskDeleteCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { yes: true, json: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ deleted: true, taskId: 'task-001' });
  });

  it('TD-03: missing taskId returns exitCode 1', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskDeleteCommand.execute(
      ctx,
      mockCLIInput({ argv: [], flags: { yes: true } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('TD-04: missing --yes returns exitCode 1 with hint', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskDeleteCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: {} }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
    expect(server.requests).toHaveLength(0);
  });

  it('TD-05: API error returns exitCode 1', async () => {
    server.failNext(404, 'Not found', 'ITEM_015');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskDeleteCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { yes: true } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });

  it('TD-06: --dry-run shows intent, HTTP is NOT called', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskDeleteCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { 'dry-run': true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests).toHaveLength(0);
    expect(captured.infos.length).toBeGreaterThan(0);
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('task-001');
  });

  it('TD-07: --dry-run with --yes still shows intent only (dry-run wins)', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await taskDeleteCommand.execute(
      ctx,
      mockCLIInput({ argv: ['task-001'], flags: { 'dry-run': true, yes: true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(server.requests).toHaveLength(0);
    expect(captured.infos.length).toBeGreaterThan(0);
  });
});
