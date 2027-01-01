import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginCommandContextV3 } from '@kb-labs/sdk';
import { createTestContext } from '@kb-labs/sdk/testing';
import { afterEach, expect, it, vi } from 'vitest';
import rollbackCommand from '../../src/cli/commands/rollback.js';
import { ChangeTrackingMiddleware, getFileChangeSummaries } from '../../src/core/middleware/builtin/change-tracking-middleware.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { ChangeStore } from '../../src/history/index.js';
import rollbackHandler from '../../src/rest/handlers/rollback-handler.js';
import { makeRunCtx, makeToolExecCtx } from '../../src/sdk/testing.js';
import { createFsReadTool, createFsReplaceTool } from '../../src/tools/tools/filesystem/filesystem.js';

const roots: string[] = [];
const sessionId = 'fixture';
const file = 'sample.txt';

async function setup() {
  const cwd = await mkdtemp(join(tmpdir(), 'kb-replacement-history-'));
  roots.push(cwd);
  const filePath = join(cwd, file);
  const run = makeRunCtx({ sessionId, requestId: 'original-run' });
  const tracking = new ChangeTrackingMiddleware({ sessionId, agentId: 'original-agent', workingDir: cwd });
  tracking.onStart(run);
  return { cwd, filePath, run, tracking };
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true })));
});

// case: S-372.10
it('records a real fs_replace as a patch and keeps failed replacements out of history', async () => {
  const { cwd, filePath, run, tracking } = await setup();
  await writeFile(filePath, 'setting=original\n');
  const context = { workingDir: cwd, filesRead: new Set<string>(), filesReadHash: new Map<string, string>() };
  expect((await createFsReadTool(context).executor({ path: file })).success).toBe(true);
  const replace = createFsReplaceTool(context);
  for (const [match, success] of [['original', true], ['absent', false]] as const) {
    const input = { path: file, match, replacement: 'updated' };
    const result = await replace.executor(input);
    expect(result.success).toBe(success);
    const exec = makeToolExecCtx(run, { toolName: 'fs_replace', input });
    await tracking.afterToolExec(exec, {
      toolCallId: exec.toolCallId, success: result.success, output: result.output ?? '', metadata: result.metadata,
    });
  }

  const changes = await new ChangeStore(cwd).listRun(sessionId, run.requestId);
  expect(changes).toHaveLength(1);
  expect(changes[0]).toMatchObject({
    filePath: file, operation: 'patch', agentId: 'original-agent', runId: run.requestId,
    before: { content: 'setting=original\n' }, after: { content: 'setting=updated\n' },
  });
  expect(getFileChangeSummaries(run)).toMatchObject([{ changeId: changes[0]!.id, filePath: file, operation: 'patch' }]);
  expect(await tracking.rollbackRun(sessionId, cwd)).toEqual({ rolledBack: 1, errors: [] });
  expect(await readFile(filePath, 'utf8')).toBe('setting=original\n');
});

// case: S-372.11
it('preserves a later external edit under explicit CLI or middleware rollback', async () => {
  const { cwd, filePath, tracking, run } = await setup();
  await tracking.changeStore.save({
    sessionId, runId: run.requestId, agentId: 'original-agent', filePath: file, operation: 'patch',
    beforeContent: 'original\n', afterContent: 'agent change\n',
  });
  await writeFile(filePath, 'agent change\nlater author\n');

  const ctx = { cwd, host: 'cli' } as PluginCommandContextV3;
  const cli = await rollbackCommand.execute(ctx, { 'session-id': sessionId, file, json: true });
  expect(cli).toMatchObject({ success: false, rolledBack: 0, errors: [expect.stringMatching(/sample\.txt.*changed/i)] });
  const middleware = await tracking.rollbackRun(sessionId, cwd);
  expect(middleware).toMatchObject({ rolledBack: 0, errors: [expect.stringMatching(/sample\.txt.*changed/i)] });
  expect(await readFile(filePath, 'utf8')).toBe('agent change\nlater author\n');
});

// case: S-372.11
it.each(['second edit\n', 'first edit\n'])('rolls back consecutive edits in order from current content %j', async current => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { cwd, filePath, tracking, run } = await setup();
  const change = { sessionId, runId: run.requestId, agentId: 'original-agent', filePath: file, operation: 'patch' as const };
  await tracking.changeStore.save({ ...change, beforeContent: 'original\n', afterContent: 'first edit\n' });
  await tracking.changeStore.save({ ...change, beforeContent: 'first edit\n', afterContent: 'second edit\n' });
  await writeFile(filePath, current);

  const result = await tracking.rollbackRun(sessionId, cwd);
  if (current === 'second edit\n') {
    expect(result).toEqual({ rolledBack: 2, errors: [] });
    expect(await readFile(filePath, 'utf8')).toBe('original\n');
  } else {
    expect(result.rolledBack).toBe(0);
    expect(result.errors).toHaveLength(2);
    expect(await readFile(filePath, 'utf8')).toBe(current);
  }
});

async function setupRestRollback(cwd: string) {
  const { ctx } = createTestContext({
    cwd,
    host: 'rest',
    hostContext: {
      host: 'rest', method: 'POST', path: `/sessions/${sessionId}/rollback`,
      requestId: 'rollback-request', traceId: 'rollback-trace', canApprove: true,
    },
    syncSingleton: false,
  });
  await new SessionManager(cwd).createSession({
    sessionId, agentId: 'original-agent', mode: 'execute', task: 'Replace a fixture value',
  });
  return ctx;
}

// case: S-372.12
it('preserves an external edit by default and restores the original with an explicit REST override', async () => {
  const { cwd, filePath, run, tracking } = await setup();
  const ctx = await setupRestRollback(cwd);
  await writeFile(filePath, 'setting=original\n');
  const context = { workingDir: cwd, filesRead: new Set<string>(), filesReadHash: new Map<string, string>() };
  expect((await createFsReadTool(context).executor({ path: file })).success).toBe(true);
  const input = { path: file, match: 'original', replacement: 'updated' };
  const result = await createFsReplaceTool(context).executor(input);
  expect(result.success).toBe(true);
  const exec = makeToolExecCtx(run, { toolName: 'fs_replace', input });
  await tracking.afterToolExec(exec, {
    toolCallId: exec.toolCallId, success: result.success, output: result.output ?? '', metadata: result.metadata,
  });
  const [change] = await tracking.changeStore.listRun(sessionId, run.requestId);
  const changeIds = [change!.id];
  const laterContent = 'setting=updated\nlater author\n';
  await writeFile(filePath, laterContent);

  const request = { params: { sessionId }, body: { changeIds } };
  expect(await rollbackHandler.execute(ctx, request)).toEqual({
    success: false, rolledBack: 0, skipped: 1,
    conflicts: [{ filePath: file, changeId: change!.id, reason: expect.stringMatching(/file changed/i) }],
  });
  expect(await readFile(filePath, 'utf8')).toBe(laterContent);

  const forced = await rollbackHandler.execute(ctx, { ...request, body: { changeIds, skipConflicts: true } });
  expect(forced).toEqual({ success: true, rolledBack: 1, skipped: 0, conflicts: [] });
  expect(await readFile(filePath, 'utf8')).toBe('setting=original\n');
});

// case: S-372.12
it('keeps an unselected change recorded in the same millisecond', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { cwd, filePath, run, tracking } = await setup();
  const ctx = await setupRestRollback(cwd);
  const patch = { sessionId, filePath: file, operation: 'patch' as const };
  const selected = await tracking.changeStore.save({
    ...patch, runId: run.requestId, agentId: 'original-agent', beforeContent: 'original\n', afterContent: 'current\n',
  });
  // The newer change ends at the same bytes, so it must be detected from history.
  const later = await tracking.changeStore.save({
    ...patch, runId: 'later-run', agentId: 'later-agent', beforeContent: 'intermediate\n', afterContent: 'current\n',
  });
  expect(later.timestamp).toBe(selected.timestamp);
  await writeFile(filePath, 'current\n');

  const request = { params: { sessionId }, body: { runId: run.requestId } };
  const result = await rollbackHandler.execute(ctx, request);
  expect(result).toEqual({
    success: false, rolledBack: 0, skipped: 1,
    conflicts: [{ filePath: file, changeId: selected.id, reason: expect.stringMatching(/later-agent.*skipConflicts/) }],
  });
  expect(await readFile(filePath, 'utf8')).toBe('current\n');

  const forced = await rollbackHandler.execute(ctx, {
    ...request, body: { ...request.body, skipConflicts: true },
  });
  expect(forced).toEqual({ success: true, rolledBack: 1, skipped: 0, conflicts: [] });
  expect(await readFile(filePath, 'utf8')).toBe('original\n');
});
